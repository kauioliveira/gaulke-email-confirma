/**
 * Duas contas podem apontar para a MESMA caixa IMAP (ex.: "Gaulke Notifica" e
 * "Reforma Tributária" leem notifica@). Sem esta regra, cada mensagem entrava
 * duas vezes e o cliente ganhava dois comentarios iguais no chamado.
 * A caixa e identificada pelo usuario + servidor IMAP (nulo = host do SMTP).
 */
export type ContaDaCaixa = { usuario: string; host: string; imapHost: string | null }

export function chaveDaCaixa(c: ContaDaCaixa): string {
  return `${c.usuario.trim().toLowerCase()}@${(c.imapHost || c.host).trim().toLowerCase()}`
}

export function mesmaCaixa(a: ContaDaCaixa, b: ContaDaCaixa): boolean {
  return chaveDaCaixa(a) === chaveDaCaixa(b)
}
