import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chaveDaCaixa, mesmaCaixa } from './mesma-caixa.ts'

const notifica = { usuario: 'notifica@contabilgaulke.com.br', host: 'smtp.exemplo.com', imapHost: 'imap.exemplo.com' }

test('duas contas no mesmo usuario e servidor sao a mesma caixa', () => {
  assert.equal(mesmaCaixa(notifica, { ...notifica }), true)
})
test('maiusculas e espacos nao separam caixas', () => {
  assert.equal(mesmaCaixa(notifica, { usuario: ' Notifica@ContabilGaulke.com.br ', host: 'x', imapHost: 'IMAP.exemplo.com' }), true)
})
test('imapHost nulo usa o host do SMTP', () => {
  assert.equal(chaveDaCaixa({ usuario: 'a@b', host: 'mail.b', imapHost: null }), 'a@b@mail.b')
  assert.equal(mesmaCaixa({ usuario: 'a@b', host: 'mail.b', imapHost: null }, { usuario: 'a@b', host: 'smtp.b', imapHost: 'mail.b' }), true)
})
test('usuario diferente e outra caixa', () => {
  assert.equal(mesmaCaixa(notifica, { ...notifica, usuario: 'financeiro@contabilgaulke.com.br' }), false)
})
test('servidor diferente e outra caixa', () => {
  assert.equal(mesmaCaixa(notifica, { ...notifica, imapHost: 'outro.com' }), false)
})
