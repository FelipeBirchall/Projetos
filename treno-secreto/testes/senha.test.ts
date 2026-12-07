import { promises as fs } from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import * as rotaEsqueci from "@/app/api/grupos/[id]/esqueci-senha/route";
import * as rotaLogin from "@/app/api/grupos/[id]/login/route";
import * as rotaRevelar from "@/app/api/grupos/[id]/revelar/route";
import * as rotaSenhas from "@/app/api/grupos/[id]/admin/senhas/route";
import { atualizarGrupo, lerGrupo, PASTA_DADOS } from "@/lib/armazenamento";
import {
  cadastrar,
  criarNovoGrupo,
  entrar,
  ESPERA_ENTRE_PEDIDOS_MS,
  meusDados,
  painelAdmin,
  pedirNovaSenha,
  reabrir,
  responderPedidoNovaSenha,
  revelarAmigo,
  sortear,
} from "@/lib/regras";
import type { Sessao } from "@/lib/sessao";
import { ErroNegocio } from "@/lib/tipos";

async function esperaErro(promessa: Promise<unknown>, status: number, trecho?: string) {
  const erro = await promessa.then(
    () => null,
    (e) => e,
  );
  expect(erro, "deveria ter dado erro").toBeInstanceOf(ErroNegocio);
  expect(erro.status).toBe(status);
  if (trecho) expect(erro.message).toContain(trecho);
}

/** Grupo com N pessoas; cada uma com a senha "senha-<nome>". */
async function grupoCom(nomes: string[]) {
  const { id, adminToken } = await criarNovoGrupo({
    nome: "Grupo senhas",
    dataTroca: "2099-12-24",
    valorMinimo: "",
    valorMaximo: "",
    prazoCadastro: "",
  });
  const sessoes: Record<string, Sessao> = {};
  for (const nome of nomes) {
    const r = await cadastrar(id, nome, `senha-${nome}`);
    sessoes[nome] = { grupoId: id, participanteId: r.participanteId, chave: r.chave, versaoChave: r.versaoChave };
  }
  const g = await lerGrupo(id);
  const ids = Object.fromEntries(g.participantes.map((p) => [p.nome, p.id]));
  return { id, adminToken, sessoes, ids };
}

/** Faz o pedido "agora" contornar a espera mínima entre pedidos (para testes de repetição). */
async function envelhecerPedido(id: string, participanteId: string) {
  await atualizarGrupo(id, (g) => {
    const p = g.participantes.find((x) => x.id === participanteId)!;
    p.pedidoNovaSenha!.criadoEm = new Date(Date.now() - ESPERA_ENTRE_PEDIDOS_MS - 1000).toISOString();
  });
}

const sessaoDeLogin = (id: string, r: { participanteId: string; chave: string; versaoChave: string }): Sessao => ({
  grupoId: id,
  ...r,
});

describe("esqueci minha senha — depois do sorteio (o caso principal)", () => {
  it("com a aprovação do organizador, a pessoa entra com a senha nova e continua vendo o MESMO amigo", async () => {
    const { id, adminToken, sessoes, ids } = await grupoCom(["Ana", "Bruno", "Carla", "Diego"]);
    await sortear(id, adminToken);
    const antes = await revelarAmigo(id, sessoes.Bruno);

    await pedirNovaSenha(id, "bruno", "nova-do-bruno");
    // Antes da aprovação: nada muda.
    await esperaErro(entrar(id, "Bruno", "nova-do-bruno"), 401);
    await expect(entrar(id, "Bruno", "senha-Bruno")).resolves.toHaveProperty("participanteId");

    const painel = await responderPedidoNovaSenha(id, adminToken, ids.Bruno, true);
    expect(painel.pedidosNovaSenha).toEqual([]);
    expect(painel.participantes.find((p) => p.nome === "Bruno")!.senhaRedefinidaEm).toBeTruthy();

    const login = await entrar(id, "Bruno", "nova-do-bruno");
    const depois = await revelarAmigo(id, sessaoDeLogin(id, login));
    expect(depois).toEqual(antes);
    // Os outros não foram afetados.
    await expect(revelarAmigo(id, sessoes.Ana)).resolves.toHaveProperty("nome");
  });

  it("a senha antiga para de funcionar e avisa que foi trocada (alarme para o dono da conta)", async () => {
    const { id, adminToken, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await sortear(id, adminToken);
    await pedirNovaSenha(id, "Carla", "carla-nova");
    await responderPedidoNovaSenha(id, adminToken, ids.Carla, true);
    await esperaErro(entrar(id, "Carla", "senha-Carla"), 401, "a senha desta pessoa foi trocada em");
  });

  it("sessões abertas com a senha antiga são encerradas depois da troca", async () => {
    const { id, adminToken, sessoes, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await sortear(id, adminToken);
    await pedirNovaSenha(id, "Ana", "ana-nova");
    await responderPedidoNovaSenha(id, adminToken, ids.Ana, true);
    await esperaErro(revelarAmigo(id, sessoes.Ana), 401, "Sua senha foi trocada");
    await esperaErro(meusDados(id, sessoes.Ana), 401);
  });

  it("recusar descarta o pedido e a senha antiga continua valendo", async () => {
    const { id, adminToken, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await sortear(id, adminToken);
    await pedirNovaSenha(id, "Ana", "tentativa-de-espiar");
    const painel = await responderPedidoNovaSenha(id, adminToken, ids.Ana, false);
    expect(painel.pedidosNovaSenha).toEqual([]);
    expect(painel.participantes.find((p) => p.nome === "Ana")!.senhaRedefinidaEm).toBeNull();
    await esperaErro(entrar(id, "Ana", "tentativa-de-espiar"), 401);
    await expect(entrar(id, "Ana", "senha-Ana")).resolves.toHaveProperty("participanteId");
  });
});

describe("proteções contra abuso", () => {
  it("sem aprovação, ninguém consegue espiar: o pedido sozinho não dá acesso a nada", async () => {
    const { id, adminToken, sessoes } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await sortear(id, adminToken);
    await pedirNovaSenha(id, "Bruno", "senha-do-espiao");
    await esperaErro(entrar(id, "Bruno", "senha-do-espiao"), 401);
    // O dono da conta é avisado do pedido pendente.
    const dados = await meusDados(id, sessoes.Bruno);
    expect(dados.eu.pedidoNovaSenhaPendente).toBe(true);
  });

  it("só o organizador aprova (token errado é recusado)", async () => {
    const { id, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await pedirNovaSenha(id, "Ana", "ana-nova");
    for (const t of [null, "", "token-falso"]) {
      await esperaErro(responderPedidoNovaSenha(id, t, ids.Ana, true), 403);
    }
  });

  it("a senha nova nunca é guardada em texto, nem enquanto aguarda", async () => {
    const { id } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await pedirNovaSenha(id, "Ana", "SenhaSuperSecreta123");
    const bruto = await fs.readFile(path.join(PASTA_DADOS, "grupos", `${id}.json`), "utf8");
    expect(bruto).not.toContain("SenhaSuperSecreta123");
  });

  it("o painel lista os pedidos sem expor nada secreto", async () => {
    const { id, adminToken } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await pedirNovaSenha(id, "Carla", "carla-nova");
    const painel = await painelAdmin(id, adminToken);
    expect(painel.pedidosNovaSenha.map((p) => p.nome)).toEqual(["Carla"]);
    expect(Object.keys(painel.pedidosNovaSenha[0]).sort()).toEqual(["criadoEm", "id", "nome"]);
    expect(JSON.stringify(painel)).not.toMatch(/senhaHash|saltSenha|saltChave|chavePrivada|chavePublica/);
  });

  it("valida o pedido: nome inexistente, senha curta e pedidos repetidos em sequência", async () => {
    const { id, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await esperaErro(pedirNovaSenha(id, "Fantasma", "1234"), 404);
    await esperaErro(pedirNovaSenha(id, "Ana", "123"), 400);
    await pedirNovaSenha(id, "Ana", "primeira");
    await esperaErro(pedirNovaSenha(id, "Ana", "segunda"), 429, "Aguarde");
    await envelhecerPedido(id, ids.Ana);
    await expect(pedirNovaSenha(id, "Ana", "segunda")).resolves.toEqual({ ok: true });
  });

  it("aprovar sem pedido pendente dá 404", async () => {
    const { id, adminToken, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await esperaErro(responderPedidoNovaSenha(id, adminToken, ids.Ana, true), 404);
  });
});

describe("contas antigas (criadas antes do recurso, sem cópia de custódia)", () => {
  async function tirarCustodia(id: string) {
    await atualizarGrupo(id, (g) => {
      for (const p of g.participantes) delete p.chavePrivadaServidor;
    });
  }

  it("ganham a cópia de custódia no próximo login", async () => {
    const { id } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await tirarCustodia(id);
    await entrar(id, "Ana", "senha-Ana");
    const g = await lerGrupo(id);
    expect(g.participantes.find((p) => p.nome === "Ana")!.chavePrivadaServidor).toBeTruthy();
    expect(g.participantes.find((p) => p.nome === "Bruno")!.chavePrivadaServidor).toBeUndefined();
  });

  it("antes do sorteio: a troca funciona (gera um par de chaves novo) e o sorteio segue normal", async () => {
    const { id, adminToken, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await tirarCustodia(id);
    await pedirNovaSenha(id, "Bruno", "bruno-novo");
    await responderPedidoNovaSenha(id, adminToken, ids.Bruno, true);
    await sortear(id, adminToken);
    const login = await entrar(id, "Bruno", "bruno-novo");
    await expect(revelarAmigo(id, sessaoDeLogin(id, login))).resolves.toHaveProperty("nome");
  });

  it("depois do sorteio, sem cópia de custódia, o pedido é recusado com explicação", async () => {
    const { id, adminToken } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await sortear(id, adminToken);
    await tirarCustodia(id);
    await esperaErro(pedirNovaSenha(id, "Carla", "carla-nova"), 409, "refazer o sorteio");
  });

  it("pedido feito antes do sorteio e aprovado depois dele é descartado, sem estragar a conta", async () => {
    const { id, adminToken, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await tirarCustodia(id);
    await pedirNovaSenha(id, "Ana", "ana-nova"); // gera par novo (não havia resultado)
    await sortear(id, adminToken); // o resultado da Ana é cifrado para o par ANTIGO
    await esperaErro(responderPedidoNovaSenha(id, adminToken, ids.Ana, true), 409, "pedir a nova senha de novo");
    expect((await painelAdmin(id, adminToken)).pedidosNovaSenha).toEqual([]); // descartado e gravado
    const login = await entrar(id, "Ana", "senha-Ana"); // a senha antiga segue funcionando
    await expect(revelarAmigo(id, sessaoDeLogin(id, login))).resolves.toHaveProperty("nome");
  });

  it("reabrir as inscrições não atrapalha um pedido pendente", async () => {
    const { id, adminToken, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await sortear(id, adminToken);
    await pedirNovaSenha(id, "Carla", "carla-nova");
    await reabrir(id, adminToken);
    await responderPedidoNovaSenha(id, adminToken, ids.Carla, true);
    await sortear(id, adminToken);
    const login = await entrar(id, "Carla", "carla-nova");
    await expect(revelarAmigo(id, sessaoDeLogin(id, login))).resolves.toHaveProperty("nome");
  });
});

describe("pelas rotas HTTP, com cookies reais", () => {
  function req(url: string, corpo: unknown, extra: Record<string, string> = {}) {
    return new NextRequest(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...extra },
      body: JSON.stringify(corpo),
    });
  }
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

  it("pedido → aprovação → login com a senha nova; o cookie antigo deixa de valer", async () => {
    const { id, adminToken, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await sortear(id, adminToken);

    const login = await rotaLogin.POST(req("http://localhost/api", { nome: "Ana", senha: "senha-Ana" }), ctx(id));
    const cookieAntigo = login.headers.getSetCookie()[0].split(";")[0];
    const revelarAntes = await rotaRevelar.POST(
      new NextRequest("http://localhost/api", { method: "POST", headers: { cookie: cookieAntigo } }),
      ctx(id),
    );
    const amigo = (await revelarAntes.json()).nome;

    const pedido = await rotaEsqueci.POST(req("http://localhost/api", { nome: "Ana", novaSenha: "ana-nova" }), ctx(id));
    expect(pedido.status).toBe(201);
    const aprov = await rotaSenhas.POST(
      req("http://localhost/api", { participanteId: ids.Ana, aprovar: true }, { "x-admin-token": adminToken }),
      ctx(id),
    );
    expect(aprov.status).toBe(200);

    const comCookieAntigo = await rotaRevelar.POST(
      new NextRequest("http://localhost/api", { method: "POST", headers: { cookie: cookieAntigo } }),
      ctx(id),
    );
    expect(comCookieAntigo.status).toBe(401);

    const novoLogin = await rotaLogin.POST(req("http://localhost/api", { nome: "Ana", senha: "ana-nova" }), ctx(id));
    expect(novoLogin.status).toBe(200);
    const cookieNovo = novoLogin.headers.getSetCookie()[0].split(";")[0];
    const revelarDepois = await rotaRevelar.POST(
      new NextRequest("http://localhost/api", { method: "POST", headers: { cookie: cookieNovo } }),
      ctx(id),
    );
    expect((await revelarDepois.json()).nome).toBe(amigo);
  });
});
