/**
 * RETROATIVO: manda ao painel os anexos das respostas de cliente que viraram
 * chamado ANTES de o painel aceitar anexos (12/2026).
 *
 * Desde 05/10/2026 o Comunica manda `anexos` ao abrir/comentar o chamado, mas
 * o painel descartava o campo. Os arquivos continuaram guardados aqui
 * (documentos/<pasta da mensagem>/...). Este script pega cada resposta que
 * virou chamado (ou comentario) e manda os arquivos do cliente + o .eml para
 * POST /api/integracoes/comunica/tickets/<uuid>/anexos — rota que ignora o que
 * o chamado ja tem, entao rodar de novo nao duplica nada.
 *
 * Uso (dentro do conteiner, onde estao o banco e os arquivos):
 *   node scripts/reenviar-anexos-painel.mjs              # SIMULA: so lista
 *   node scripts/reenviar-anexos-painel.mjs --aplicar    # manda ao painel
 *   ... --so <id da fila>         # uma linha de sys_mail_tickets so (teste)
 *   ... --destravar 96,97,98      # devolve a fila esses itens em 'erro'
 *                                 # (o proprio Comunica reprocessa; so com --aplicar)
 *
 * Painel: PAINEL_API_URL + PAINEL_API_TOKEN do ambiente; sem eles, a
 * configuracao da tela (sys_mail_config "painel_integracao"), decifrada com
 * SMTP_CRYPTO_KEY — a mesma fonte que a fila usa.
 */
import { createDecipheriv, scryptSync } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

/** teto de um pedido ao painel (mesmo da fila: base64 cresce ~33%, o proxy corta perto de 30 MB) */
export const TETO_POR_PEDIDO = 18 * 1024 * 1024

export const semAspas = v => {
  const s = String(v ?? '').trim()
  return s.length >= 2 && /^(['"]).*\1$/.test(s) ? s.slice(1, -1) : s
}

/**
 * Os arquivos de UMA mensagem que vao ao painel, na mesma regra da fila
 * (anexosDaMensagem em server/utils/painel-tickets.ts): os do cliente menos os
 * que o antivirus barrou, e o .eml original.
 */
export function arquivosDaMensagem(m) {
  if (!m?.pasta) return []
  const saida = []
  for (const a of m.anexos ?? []) {
    if (a.antivirus === 'infectado') continue
    saida.push({ relativo: `${m.pasta}/${a.arquivo}`, nome: a.nome, mimeType: a.tipo || 'application/octet-stream' })
  }
  saida.push({ relativo: `${m.pasta}/mensagem.eml`, nome: 'email-do-cliente.eml', mimeType: 'message/rfc822' })
  return saida
}

/** Agrupa os arquivos lidos em pedidos que cabem no teto. Um arquivo maior que o teto vai sozinho. */
export function emPedidos(arquivos, teto = TETO_POR_PEDIDO) {
  const pedidos = []
  let atual = []
  let total = 0
  for (const a of arquivos) {
    if (atual.length && total + a.tamanho > teto) {
      pedidos.push(atual)
      atual = []
      total = 0
    }
    atual.push(a)
    total += a.tamanho
  }
  if (atual.length) pedidos.push(atual)
  return pedidos
}

/** Caminho absoluto sem escapar da pasta de documentos (como caminhoDocumento). */
export function caminhoSeguro(base, relativo) {
  const alvo = resolve(base, relativo)
  if (!alvo.startsWith(base + sep)) throw new Error(`caminho fora da pasta de documentos: ${relativo}`)
  return alvo
}

/** Ids de --destravar: so inteiros positivos. */
export function idsDe(texto) {
  const ids = String(texto ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(Number)
  if (!ids.length || ids.some(n => !Number.isInteger(n) || n <= 0)) throw new Error(`--destravar espera ids separados por virgula, veio "${texto}"`)
  return ids
}

export function decifrar(valor, chaveBruta) {
  const [versao, iv, tag, dados] = String(valor).split(':')
  if (versao !== 'v1' || !iv || !tag || !dados) throw new Error('token do painel gravado em formato desconhecido')
  const chave = /^[0-9a-f]{64}$/i.test(chaveBruta) ? Buffer.from(chaveBruta, 'hex') : scryptSync(chaveBruta, 'gaulke-mail-smtp', 32)
  const d = createDecipheriv('aes-256-gcm', chave, Buffer.from(iv, 'base64url'))
  d.setAuthTag(Buffer.from(tag, 'base64url'))
  return Buffer.concat([d.update(Buffer.from(dados, 'base64url')), d.final()]).toString('utf8')
}

const tamanho = n => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

async function configPainel(sql) {
  const url = semAspas(process.env.PAINEL_API_URL || process.env.PAINEL_URL)
  const token = semAspas(process.env.PAINEL_API_TOKEN)
  const [linha] = await sql`select valor from sys_mail_config where chave = 'painel_integracao'`
  const c = linha?.valor
  if (c?.url && c?.tokenCifrado) {
    try {
      return { url: c.url.replace(/\/+$/, ''), token: decifrar(c.tokenCifrado, semAspas(process.env.SMTP_CRYPTO_KEY)), origem: 'tela' }
    } catch (e) {
      console.warn(`! nao decifrou o token da tela (${e.message}); tentando o do ambiente`)
    }
  }
  return url && token ? { url: url.replace(/\/+$/, ''), token, origem: 'ambiente' } : null
}

async function postar(cfg, uuid, corpo) {
  const r = await fetch(`${cfg.url}/api/integracoes/comunica/tickets/${uuid}/anexos`, {
    method: 'POST',
    headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(corpo),
    signal: AbortSignal.timeout(120_000)
  })
  const texto = await r.text()
  let json = null
  try {
    json = JSON.parse(texto)
  } catch {
    /* resposta nao-JSON */
  }
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${json?.message || json?.statusMessage || texto.slice(0, 200)}`)
  return json
}

export async function executar({ sql, aplicar, so, destravar, documentos, log = console.log, cfgPainel }) {
  const itens = await sql`
    select t.id, t.ticket_uuid, t.ticket_code, t.solicitante_user_id, t.status_envio, i.id as inbound_id, i.pasta, i.anexos, i.de
      from sys_mail_tickets t
      join sys_mail_inbound i on i.id = t.inbound_id
     where t.motivo = 'resposta'
       and t.status_envio in ('criado', 'comentado')
       and t.ticket_uuid is not null
       and i.pasta is not null
       ${so ? sql`and t.id = ${so}` : sql``}
     order by t.id`

  const cfg = aplicar ? (cfgPainel ?? (await configPainel(sql))) : null
  if (aplicar && !cfg) throw new Error('Painel nao configurado: defina PAINEL_API_URL e PAINEL_API_TOKEN, ou configure na tela.')
  log(`${aplicar ? 'APLICANDO' : 'SIMULANDO (nada e enviado; use --aplicar)'} — ${itens.length} resposta(s) com chamado${cfg ? ` — painel ${cfg.url} (token da ${cfg.origem})` : ''}`)

  const placar = { mensagens: 0, arquivos: 0, bytes: 0, faltando: 0, anexados: 0, repetidos: 0, recusados: [], falhas: [] }

  for (const it of itens) {
    const lidos = []
    for (const a of arquivosDaMensagem(it)) {
      const dados = await readFile(caminhoSeguro(documentos, a.relativo)).catch(() => null)
      if (!dados) {
        placar.faltando++
        log(`  ! fila #${it.id}: arquivo nao encontrado no disco: ${a.relativo}`)
        continue
      }
      lidos.push({ ...a, dados, tamanho: dados.length })
    }
    if (!lidos.length) continue
    placar.mensagens++
    placar.arquivos += lidos.length
    placar.bytes += lidos.reduce((t, a) => t + a.tamanho, 0)
    log(`  fila #${it.id} ${it.ticket_code ?? it.ticket_uuid} (${it.status_envio}) — ${lidos.map(a => `${a.nome} ${tamanho(a.tamanho)}`).join('; ')}`)
    if (!aplicar) continue

    for (const pedido of emPedidos(lidos)) {
      try {
        const r = await postar(cfg, it.ticket_uuid, {
          solicitanteUserId: it.solicitante_user_id ?? undefined,
          anexos: pedido.map(a => ({ nome: a.nome, mimeType: a.mimeType, base64: a.dados.toString('base64') }))
        })
        placar.anexados += r.anexados?.length ?? 0
        placar.repetidos += r.repetidos?.length ?? 0
        for (const x of r.recusados ?? []) placar.recusados.push(`${it.ticket_code}: ${x.nome} (${x.motivo})`)
      } catch (e) {
        placar.falhas.push(`fila #${it.id} ${it.ticket_code ?? it.ticket_uuid}: ${e.message}`)
        log(`    FALHOU: ${e.message}`)
      }
    }
  }

  if (destravar?.length) {
    const travados = await sql`select id, motivo, status_envio, left(erro, 120) as erro from sys_mail_tickets where id in ${sql(destravar)}`
    for (const t of travados) log(`  fila #${t.id} (${t.motivo}) esta '${t.status_envio}': ${t.erro ?? '—'}`)
    if (aplicar) {
      const feitos = await sql`
        update sys_mail_tickets
           set status_envio = 'pendente', tentativas = 0, erro = null, proxima_tentativa_em = now(), atualizado_em = now()
         where id in ${sql(destravar)} and status_envio = 'erro'
        returning id`
      log(`  destravados: ${feitos.map(f => `#${f.id}`).join(', ') || 'nenhum (so destrava o que esta em erro)'} — o Comunica reprocessa no proximo ciclo da fila`)
    }
  }

  log('')
  log(`Mensagens: ${placar.mensagens} | arquivos: ${placar.arquivos} (${tamanho(placar.bytes)}) | faltando no disco: ${placar.faltando}`)
  if (aplicar) {
    log(`Painel: ${placar.anexados} anexado(s), ${placar.repetidos} ja estava(m) la, ${placar.recusados.length} recusado(s), ${placar.falhas.length} falha(s)`)
    for (const r of placar.recusados) log(`  recusado: ${r}`)
    for (const f of placar.falhas) log(`  falha: ${f}`)
  }
  return placar
}

// rodando como script (e nao importado pelo teste)
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2)
  const valor = nome => {
    const i = args.indexOf(nome)
    return i >= 0 ? args[i + 1] : undefined
  }
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('DATABASE_URL nao definida.')
    process.exit(1)
  }
  const { default: postgres } = await import('postgres')
  const sql = postgres(url, { max: 1 })
  try {
    const placar = await executar({
      sql,
      aplicar: args.includes('--aplicar'),
      so: valor('--so') ? Number(valor('--so')) : null,
      destravar: valor('--destravar') ? idsDe(valor('--destravar')) : null,
      documentos: resolve(process.cwd(), semAspas(process.env.DOCUMENTOS_DIR) || './storage/documentos')
    })
    process.exitCode = placar.falhas.length ? 1 : 0
  } catch (e) {
    console.error(e.message)
    process.exitCode = 1
  } finally {
    await sql.end()
  }
}
