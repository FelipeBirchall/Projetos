export type Participante = {
  id: string;
  nome: string;
  criadoEm: string;
  /** scrypt(senha, saltSenha) — só para verificar a senha */
  senhaHash: string;
  saltSenha: string;
  /** salt para derivar a chave que protege a chave privada */
  saltChave: string;
  /** Chave pública RSA: qualquer um pode cifrar PARA esta pessoa */
  chavePublica: string;
  /** Chave privada RSA cifrada com uma chave derivada da senha da pessoa */
  chavePrivadaCifrada: string;
  /** id do amigo secreto, cifrado com a chave pública da pessoa (RN14) */
  amigoCifrado: string | null;
  visualizou: boolean;
  listaDesejos: string[];
  tentativasFalhas: number;
  bloqueadoAte: string | null;
  /**
   * Cópia da chave privada cifrada com a chave de custódia do servidor.
   * Só serve para trocar a senha num "esqueci minha senha" aprovado pelo organizador.
   */
  chavePrivadaServidor?: string;
  /** Quando a senha foi trocada pela última vez via "esqueci minha senha". */
  senhaRedefinidaEm?: string | null;
  /** Pedido de nova senha aguardando o organizador (a senha nova nunca é guardada em texto). */
  pedidoNovaSenha?: PedidoNovaSenha | null;
};

export type PedidoNovaSenha = {
  criadoEm: string;
  saltSenha: string;
  senhaHash: string;
  saltChave: string;
  /** Chave privada já cifrada com a senha nova, pronta para entrar em vigor ao aprovar. */
  chavePrivadaCifrada: string;
  /**
   * Só quando a pessoa ainda não tinha cópia de custódia e o sorteio não tinha acontecido:
   * nesse caso geramos um par de chaves novo (não há resultado a preservar).
   */
  chavePublica?: string;
  chavePrivadaServidor?: string;
};

export type StatusGrupo = "aberto" | "sorteado";

export type Grupo = {
  id: string;
  nome: string;
  dataTroca: string;
  /** Faixa de valor do presente, em centavos (null = sem limite). */
  valorMinimo?: number | null;
  valorMaximo?: number | null;
  /** Campo antigo, texto livre: só existe em grupos criados antes da faixa mínimo/máximo. */
  valorSugerido?: string;
  prazoCadastro: string | null;
  criadoEm: string;
  adminTokenHash: string;
  status: StatusGrupo;
  sorteadoEm: string | null;
  participantes: Participante[];
  /** Pares que não podem se tirar (casais). Vale nos dois sentidos. */
  exclusoes: [string, string][];
  /** Aumenta a cada gravação; impede que duas gravações simultâneas se sobrescrevam. */
  versao?: number;
};

export class ErroNegocio extends Error {
  constructor(
    public status: number,
    mensagem: string,
  ) {
    super(mensagem);
  }
}
