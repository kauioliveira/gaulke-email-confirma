// Teste do retroativo de anexos (scripts/reenviar-anexos-painel.mjs).
// Banco falso e um servidor HTTP local no lugar do painel: nada sai da maquina.
//
//   node --test scripts/reenviar-anexos-painel.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { createCipheriv, randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { arquivosDaMensagem, emPedidos, caminhoSeguro, idsDe, decifrar, executar } from './reenviar-anexos-painel.mjs'

test('arquivos da mensagem: os do cliente sem infectado, e o .eml', () => {
  const r = arquivosDaMensagem({
    pasta: 'caixa/10',
    anexos: [
      { nome: 'nota.pdf', tipo: 'application/pdf', arquivo: '1-nota.pdf', antivirus: 'limpo' },
      { nome: 'virus.doc', tipo: 'application/msword', arquivo: '2-virus.doc', antivirus: 'infectado' }
    ]
  })
  assert.deepEqual(
    r.map(a => [a.nome, a.relativo]),
    [
      ['nota.pdf', 'caixa/10/1-nota.pdf'],
      ['email-do-cliente.eml', 'caixa/10/mensagem.eml']
    ]
  )
})

test('mensagem sem pasta nao manda nada', () => {
  assert.deepEqual(arquivosDaMensagem({ pasta: null, anexos: [] }), [])
})

test('pedidos respeitam o teto; arquivo maior que o teto vai sozinho', () => {
  const p = emPedidos([{ tamanho: 6 }, { tamanho: 5 }, { tamanho: 20 }, { tamanho: 1 }], 10)
  assert.deepEqual(
    p.map(x => x.map(a => a.tamanho)),
    [[6], [5], [20], [1]]
  )
  assert.deepEqual(
    emPedidos([{ tamanho: 3 }, { tamanho: 3 }, { tamanho: 3 }], 10).map(x => x.length),
    [3]
  )
})

test('caminho nao escapa da pasta de documentos', () => {
  assert.equal(caminhoSeguro('/docs', 'caixa/1/a.pdf'), '/docs/caixa/1/a.pdf')
  assert.throws(() => caminhoSeguro('/docs', '../etc/passwd'))
})

test('--destravar so aceita ids inteiros', () => {
  assert.deepEqual(idsDe('96, 97,98'), [96, 97, 98])
  assert.throws(() => idsDe('96;drop'))
  assert.throws(() => idsDe(''))
})

test('decifra o token da tela com a mesma cifra do Comunica', () => {
  const chave = randomBytes(32).toString('hex')
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', Buffer.from(chave, 'hex'), iv)
  const dados = Buffer.concat([c.update('gk_segredo', 'utf8'), c.final()])
  const cifrado = ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), dados.toString('base64url')].join(':')
  assert.equal(decifrar(cifrado, chave), 'gk_segredo')
  assert.throws(() => decifrar(cifrado, randomBytes(32).toString('hex')))
})

/** sql falso: responde pelas palavras da consulta e registra o que foi pedido */
function sqlFalso({ itens, travados = [] }) {
  const chamadas = []
  const sql = (partes, ...valores) => {
    if (!Array.isArray(partes) || !partes.raw) return { lista: partes }
    const texto = partes.join('?')
    chamadas.push(texto)
    if (!texto.trim()) return ''
    if (texto.includes('update sys_mail_tickets')) return Promise.resolve(travados.filter(t => t.status_envio === 'erro').map(t => ({ id: t.id })))
    if (texto.includes('from sys_mail_tickets where id in')) return Promise.resolve(travados)
    if (texto.includes('from sys_mail_tickets t')) return Promise.resolve(itens)
    return Promise.resolve([])
  }
  return { sql, chamadas }
}

async function painelFalso(responder) {
  const pedidos = []
  const srv = createServer((req, res) => {
    let corpo = ''
    req.on('data', c => (corpo += c))
    req.on('end', () => {
      pedidos.push({ url: req.url, auth: req.headers.authorization, corpo: JSON.parse(corpo) })
      const [status, json] = responder(pedidos.at(-1))
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(json))
    })
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${srv.address().port}`, pedidos, fechar: () => new Promise(r => srv.close(r)) }
}

async function acervo() {
  const docs = await mkdtemp(join(tmpdir(), 'teste-retro-'))
  await mkdir(join(docs, 'caixa/10'), { recursive: true })
  await writeFile(join(docs, 'caixa/10/1-nota.pdf'), '%PDF nota')
  await writeFile(join(docs, 'caixa/10/mensagem.eml'), 'From: cliente')
  return docs
}

const item = {
  id: 1,
  ticket_uuid: 'tk-1',
  ticket_code: 'TCK-1',
  solicitante_user_id: 37,
  status_envio: 'criado',
  pasta: 'caixa/10',
  anexos: [{ nome: 'nota.pdf', tipo: 'application/pdf', arquivo: '1-nota.pdf', antivirus: 'limpo' }]
}

test('simular nao chama o painel nem destrava nada', async () => {
  const docs = await acervo()
  const { sql, chamadas } = sqlFalso({ itens: [item], travados: [{ id: 96, motivo: 'resposta', status_envio: 'erro' }] })
  const linhas = []
  const placar = await executar({ sql, aplicar: false, destravar: [96], documentos: docs, log: l => linhas.push(l) })
  assert.equal(placar.arquivos, 2)
  assert.equal(placar.anexados, 0)
  assert.ok(!chamadas.some(c => c.includes('update')), 'simular nao pode dar update')
  assert.match(linhas[0], /SIMULANDO/)
  await rm(docs, { recursive: true })
})

test('aplicar manda os arquivos em base64, como o solicitante, e soma o placar', async () => {
  const docs = await acervo()
  const painel = await painelFalso(() => [200, { ok: true, anexados: ['nota.pdf'], repetidos: ['email-do-cliente.eml'], recusados: [] }])
  const { sql } = sqlFalso({ itens: [item] })
  const placar = await executar({ sql, aplicar: true, documentos: docs, log: () => {}, cfgPainel: { url: painel.url, token: 'gk_x', origem: 'teste' } })
  await painel.fechar()
  assert.equal(painel.pedidos.length, 1)
  const p = painel.pedidos[0]
  assert.equal(p.url, '/api/integracoes/comunica/tickets/tk-1/anexos')
  assert.equal(p.auth, 'Bearer gk_x')
  assert.equal(p.corpo.solicitanteUserId, 37)
  assert.deepEqual(p.corpo.anexos.map(a => a.nome), ['nota.pdf', 'email-do-cliente.eml'])
  assert.equal(Buffer.from(p.corpo.anexos[0].base64, 'base64').toString(), '%PDF nota')
  assert.equal(placar.anexados, 1)
  assert.equal(placar.repetidos, 1)
  await rm(docs, { recursive: true })
})

test('arquivo sumido do disco e contado e o resto segue', async () => {
  const docs = await acervo()
  await rm(join(docs, 'caixa/10/mensagem.eml'))
  const painel = await painelFalso(() => [200, { anexados: ['nota.pdf'], repetidos: [], recusados: [] }])
  const { sql } = sqlFalso({ itens: [item] })
  const placar = await executar({ sql, aplicar: true, documentos: docs, log: () => {}, cfgPainel: { url: painel.url, token: 'gk_x', origem: 'teste' } })
  await painel.fechar()
  assert.equal(placar.faltando, 1)
  assert.deepEqual(painel.pedidos[0].corpo.anexos.map(a => a.nome), ['nota.pdf'])
  await rm(docs, { recursive: true })
})

test('erro do painel (chamado mesclado = 409) vira falha listada, sem parar o lote', async () => {
  const docs = await acervo()
  const painel = await painelFalso(p => (p.url.includes('tk-1') ? [409, { message: 'Chamado mesclado' }] : [200, { anexados: ['nota.pdf'] }]))
  const { sql } = sqlFalso({ itens: [item, { ...item, id: 2, ticket_uuid: 'tk-2', ticket_code: 'TCK-2' }] })
  const placar = await executar({ sql, aplicar: true, documentos: docs, log: () => {}, cfgPainel: { url: painel.url, token: 'gk_x', origem: 'teste' } })
  await painel.fechar()
  assert.equal(placar.falhas.length, 1)
  assert.match(placar.falhas[0], /TCK-1.*409/)
  assert.equal(placar.anexados, 1)
  await rm(docs, { recursive: true })
})

test('aplicar com --destravar so devolve a fila o que esta em erro', async () => {
  const docs = await acervo()
  const { sql, chamadas } = sqlFalso({
    itens: [],
    travados: [
      { id: 96, motivo: 'resposta_enviada', status_envio: 'erro' },
      { id: 97, motivo: 'resposta', status_envio: 'criado' }
    ]
  })
  const linhas = []
  await executar({ sql, aplicar: true, destravar: [96, 97], documentos: docs, log: l => linhas.push(l), cfgPainel: { url: 'http://x', token: 'x', origem: 'teste' } })
  assert.ok(chamadas.some(c => c.includes("where id in ? and status_envio = 'erro'")))
  assert.ok(linhas.some(l => /destravados: #96$|destravados: #96 /.test(l)))
  await rm(docs, { recursive: true })
})
