// Small order-management application used for the end-to-end validation with a real agent.
// It has a login form, a confirmation dialog and one deliberate defect: quantity 100 is accepted
// although the rule is 1–99.
import http from "node:http";

const port = Number(process.argv[2] ?? 47950);
const USERS = { tester: "demo-password" };
const orders = [
  { id: "ORD-1001", item: "Printer paper", qty: 10, status: "Open" },
  { id: "ORD-1002", item: "Toner cartridge", qty: 2, status: "Open" },
  { id: "ORD-1003", item: "Desk lamp", qty: 1, status: "Shipped" },
];
let next = 1004;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (title, body) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)} — Demo Orders</title>
<style>body{font-family:sans-serif;margin:2rem}table{border-collapse:collapse}td,th{border:1px solid #999;padding:.3rem .6rem}.error{color:#b00}</style></head>
<body>${body}</body></html>`;
const user = (req) => /(?:^|;\s*)session=([a-z]+)/.exec(req.headers.cookie ?? "")?.[1];
const send = (res, status, html, headers = {}) => {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers });
  res.end(html);
};
const body = (req) =>
  new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => resolve(new URLSearchParams(b)));
  });

function ordersPage(u, message = "") {
  const rows = orders
    .map(
      (o) => `<tr><td>${o.id}</td><td>${esc(o.item)}</td><td>${o.qty}</td><td data-status="${o.id}">${o.status}</td>
<td>${o.status === "Open" ? `<button type="button" data-cancel="${o.id}">Cancel ${o.id}</button>` : ""}</td></tr>`,
    )
    .join("");
  return page(
    "Orders",
    `<p>Signed in as <strong>${esc(u)}</strong> · <a href="/logout">Sign out</a></p>
<h1>Orders</h1>${message ? `<p role="status">${esc(message)}</p>` : ""}
<p><a href="/orders/new">New order</a></p>
<table><thead><tr><th>Order</th><th>Item</th><th>Quantity</th><th>Status</th><th>Actions</th></tr></thead><tbody>${rows}</tbody></table>
<script>
document.querySelectorAll("[data-cancel]").forEach((b) => b.addEventListener("click", async () => {
  const id = b.dataset.cancel;
  if (!confirm("Cancel order " + id + "? This cannot be undone.")) return;
  const r = await fetch("/api/orders/" + id + "/cancel", { method: "POST" });
  if (r.ok) { document.querySelector('[data-status="' + id + '"]').textContent = "Cancelled"; b.remove(); }
}));
</script>`,
  );
}

function newOrderPage(error = "", values = {}) {
  return page(
    "New order",
    `<h1>New order</h1>${error ? `<p class="error" role="alert">${esc(error)}</p>` : ""}
<form method="post" action="/orders">
<p><label>Item <input name="item" value="${esc(values.item ?? "")}"></label></p>
<p><label>Quantity <input name="qty" type="text" inputmode="numeric" value="${esc(values.qty ?? "")}"></label> (1–99)</p>
<p><button type="submit">Create order</button> <a href="/orders">Back to orders</a></p>
</form>`,
  );
}

http
  .createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://localhost");
    if (u.pathname === "/login" && req.method === "GET")
      return send(
        res,
        200,
        page(
          "Sign in",
          `<h1>Sign in</h1>${u.searchParams.get("failed") ? '<p class="error" role="alert">Invalid user name or password.</p>' : ""}
<form method="post" action="/login"><p><label>User name <input name="username" autofocus autocomplete="username"></label></p>
<p><label>Password <input name="password" type="password" autocomplete="current-password"></label></p><p><button type="submit">Sign in</button></p></form>`,
        ),
      );
    if (u.pathname === "/login" && req.method === "POST") {
      const f = await body(req);
      const name = f.get("username") ?? "";
      if (USERS[name] && USERS[name] === f.get("password")) return send(res, 302, "", { location: "/orders", "set-cookie": `session=${name}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400` });
      return send(res, 302, "", { location: "/login?failed=1" });
    }
    if (u.pathname === "/logout") return send(res, 302, "", { location: "/login", "set-cookie": "session=; Path=/; Max-Age=0" });
    const who = user(req);
    if (!who) return send(res, 302, "", { location: "/login" });
    if (u.pathname === "/" || (u.pathname === "/orders" && req.method === "GET")) return send(res, 200, ordersPage(who, u.searchParams.get("created") ? `Order ${u.searchParams.get("created")} created.` : ""));
    if (u.pathname === "/orders/new") return send(res, 200, newOrderPage());
    if (u.pathname === "/orders" && req.method === "POST") {
      const f = await body(req);
      const item = (f.get("item") ?? "").trim();
      const raw = (f.get("qty") ?? "").trim();
      const qty = Number(raw);
      if (!item) return send(res, 422, newOrderPage("Item is required.", { item, qty: raw }));
      // Defect: the upper bound should reject 100.
      if (!/^\d+$/.test(raw) || qty < 1 || qty > 100) return send(res, 422, newOrderPage("Quantity must be a whole number between 1 and 99.", { item, qty: raw }));
      const id = `ORD-${next++}`;
      orders.push({ id, item, qty, status: "Open" });
      return send(res, 303, "", { location: `/orders?created=${id}` });
    }
    const m = /^\/api\/orders\/(ORD-\d+)\/cancel$/.exec(u.pathname);
    if (m && req.method === "POST") {
      const o = orders.find((x) => x.id === m[1]);
      if (!o || o.status !== "Open") return send(res, 409, "");
      o.status = "Cancelled";
      return send(res, 204, "");
    }
    send(res, 404, page("Not found", "<h1>Not found</h1>"));
  })
  .listen(port, "127.0.0.1", () => console.log(`Demo Orders: http://127.0.0.1:${port}/`));
