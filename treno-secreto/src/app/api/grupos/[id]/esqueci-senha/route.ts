import { corpoJson, ok, rota, texto } from "@/lib/http";
import { pedirNovaSenha } from "@/lib/regras";

/** "Esqueci minha senha": cria um pedido que só vale depois que o organizador aprovar. */
export const POST = rota(async (req, { id }) => {
  const c = await corpoJson(req);
  const novaSenha = typeof c.novaSenha === "string" ? c.novaSenha : "";
  return ok(await pedirNovaSenha(id, texto(c.nome), novaSenha), 201);
});
