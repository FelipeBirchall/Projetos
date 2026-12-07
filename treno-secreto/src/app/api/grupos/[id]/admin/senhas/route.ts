import { corpoJson, ok, rota, texto } from "@/lib/http";
import { responderPedidoNovaSenha } from "@/lib/regras";

/** O organizador aprova ou recusa um pedido de nova senha. */
export const POST = rota(async (req, { id }) => {
  const c = await corpoJson(req);
  return ok(await responderPedidoNovaSenha(id, req.headers.get("x-admin-token"), texto(c.participanteId), c.aprovar === true));
});
