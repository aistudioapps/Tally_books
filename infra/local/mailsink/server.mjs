/**
 * Local mail sink (D-062): an SMTP receiver that KEEPS messages in memory, plus a small HTTP API for tests.
 * LOCAL AND CI ONLY. It never relays anything anywhere, stores nothing on disk, and is published on 127.0.0.1 only.
 *
 *   SMTP  :1025   EHLO/HELO, MAIL FROM, RCPT TO, DATA, RSET, NOOP, QUIT (no AUTH, no STARTTLS)
 *   HTTP  :8025   GET /health             -> {"status":"ok"}
 *                 GET /messages           -> JSON array of received messages, oldest first
 *                 DELETE /messages        -> forget all messages (204)
 *                 GET /templates/<name>   -> an e-mail template file for the Auth server (confirmation.html, recovery.html)
 *
 * No dependencies: node:net, node:http, node:fs only. Messages are capped (200 messages, 256 KiB each); the oldest are
 * dropped first. The body of every message is decoded (quoted-printable / base64) so a test can read the link in it.
 */
import { createServer as createHttpServer } from "node:http";
import { createServer as createSmtpServer } from "node:net";
import { readFile } from "node:fs/promises";
import path from "node:path";

const SMTP_PORT = Number(process.env.SINK_SMTP_PORT ?? 1025);
const HTTP_PORT = Number(process.env.SINK_HTTP_PORT ?? 8025);
const TEMPLATES_DIR = process.env.SINK_TEMPLATES_DIR ?? "/templates";
const MAX_MESSAGES = 200;
const MAX_MESSAGE_BYTES = 256 * 1024;
const TEMPLATE_NAME = /^[a-z0-9_-]{1,40}\.html$/;

/** @type {Array<{id:number, receivedAt:string, from:string, to:string[], subject:string, contentType:string, text:string, raw:string}>} */
const messages = [];
let nextId = 1;

function decodeQuotedPrintable(input) {
  return Buffer.from(
    input
      .replace(/=\r?\n/g, "")
      .replace(/=([0-9A-Fa-f]{2})/g, (_m, hex) => String.fromCharCode(Number.parseInt(hex, 16))),
    "latin1",
  ).toString("utf8");
}

function parseHeaders(block) {
  const headers = {};
  const unfolded = block.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return headers;
}

function splitMessage(raw) {
  const match = /\r?\n\r?\n/.exec(raw);
  if (!match) return { headers: parseHeaders(raw), body: "" };
  return { headers: parseHeaders(raw.slice(0, match.index)), body: raw.slice(match.index + match[0].length) };
}

function decodeBody(headers, body) {
  const encoding = (headers["content-transfer-encoding"] ?? "7bit").toLowerCase();
  if (encoding === "quoted-printable") return decodeQuotedPrintable(body);
  if (encoding === "base64") return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
  return body;
}

/** Decoded text of a message; multipart messages: every part decoded and joined (best effort, enough for a link). */
function extractText(raw) {
  const { headers, body } = splitMessage(raw);
  const type = headers["content-type"] ?? "text/plain";
  const boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1];
  if (/^multipart\//i.test(type) && boundary) {
    return body
      .split(`--${boundary}`)
      .slice(1)
      .filter((part) => !part.startsWith("--"))
      .map((part) => {
        const piece = splitMessage(part.replace(/^\r?\n/, ""));
        return decodeBody(piece.headers, piece.body);
      })
      .join("\n----\n");
  }
  return decodeBody(headers, body);
}

function store(from, to, raw) {
  const { headers } = splitMessage(raw);
  messages.push({
    id: nextId++,
    receivedAt: new Date().toISOString(),
    from,
    to,
    subject: headers.subject ?? "",
    contentType: headers["content-type"] ?? "",
    text: extractText(raw),
    raw,
  });
  while (messages.length > MAX_MESSAGES) messages.shift();
}

const smtp = createSmtpServer((socket) => {
  socket.setTimeout(30_000, () => socket.destroy());
  socket.on("error", () => undefined);
  const say = (line) => socket.write(`${line}\r\n`);
  say("220 mailsink ESMTP");
  let buffer = "";
  let inData = false;
  let from = "";
  let to = [];

  socket.on("data", (chunk) => {
    buffer += chunk.toString("latin1");
    for (;;) {
      if (inData) {
        const end = buffer.indexOf("\r\n.\r\n");
        if (end === -1) {
          if (buffer.length > MAX_MESSAGE_BYTES) {
            say("552 5.3.4 message too large");
            socket.end();
          }
          return;
        }
        const raw = buffer.slice(0, end).replace(/^\.\./gm, ".");
        buffer = buffer.slice(end + 5);
        inData = false;
        store(from, to, raw);
        from = "";
        to = [];
        say("250 2.0.0 queued");
        continue;
      }
      const nl = buffer.indexOf("\r\n");
      if (nl === -1) return;
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 2);
      const upper = line.toUpperCase();
      if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
        say("250-mailsink");
        say("250-8BITMIME");
        say("250 SIZE 262144");
      } else if (upper.startsWith("MAIL FROM:")) {
        from = line.slice(10).replace(/[<>]/g, "").trim().split(" ")[0] ?? "";
        to = [];
        say("250 2.1.0 ok");
      } else if (upper.startsWith("RCPT TO:")) {
        to.push(line.slice(8).replace(/[<>]/g, "").trim().split(" ")[0] ?? "");
        say("250 2.1.5 ok");
      } else if (upper === "DATA") {
        inData = true;
        say("354 end data with <CRLF>.<CRLF>");
      } else if (upper === "RSET") {
        from = "";
        to = [];
        say("250 2.0.0 ok");
      } else if (upper === "NOOP") {
        say("250 2.0.0 ok");
      } else if (upper === "QUIT") {
        say("221 2.0.0 bye");
        socket.end();
        return;
      } else {
        say("502 5.5.2 command not recognised");
      }
    }
  });
});

const http = createHttpServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://sink.invalid");
  const send = (status, body, type = "application/json; charset=utf-8") => {
    res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(body);
  };
  if (req.method === "GET" && url.pathname === "/health") return send(200, JSON.stringify({ status: "ok" }));
  if (url.pathname === "/messages") {
    if (req.method === "GET") return send(200, JSON.stringify(messages));
    if (req.method === "DELETE") {
      messages.length = 0;
      res.writeHead(204, { "cache-control": "no-store" });
      return res.end();
    }
    return send(405, JSON.stringify({ error: "method not allowed" }));
  }
  const template = /^\/templates\/([^/]+)$/.exec(url.pathname)?.[1];
  if (req.method === "GET" && template !== undefined) {
    if (!TEMPLATE_NAME.test(template)) return send(404, JSON.stringify({ error: "not found" }));
    try {
      return send(200, await readFile(path.join(TEMPLATES_DIR, template)), "text/html; charset=utf-8");
    } catch {
      return send(404, JSON.stringify({ error: "not found" }));
    }
  }
  return send(404, JSON.stringify({ error: "not found" }));
});

smtp.listen(SMTP_PORT, "0.0.0.0", () => console.log(`mailsink smtp :${SMTP_PORT}`));
http.listen(HTTP_PORT, "0.0.0.0", () => console.log(`mailsink http :${HTTP_PORT}`));
