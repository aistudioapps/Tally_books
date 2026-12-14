/**
 * A tiny in-process SMTP receiver for unit tests (D-062). `node:net` only: no dependency, no network beyond 127.0.0.1.
 * It speaks just enough ESMTP for nodemailer (EHLO, AUTH PLAIN/LOGIN, MAIL, RCPT, DATA, RSET, QUIT) and can be told to
 * misbehave: refuse the login, refuse a recipient, answer 4xx/5xx, or never answer at all.
 */
import net from "node:net";

export interface FakeSmtpOptions {
  /** `silent`: accept the TCP connection and never send the greeting (a hung server). */
  behaviour?: "normal" | "silent";
  /** When set, AUTH must present exactly this user and password, otherwise `535`. Without it AUTH is not offered. */
  credentials?: { user: string; password: string };
  /** Reply to `MAIL FROM` (default `250 ok`). */
  mailReply?: string;
  /** Reply to every `RCPT TO` (default `250 ok`). */
  rcptReply?: string;
  /** Reply after the message data (default `250 2.0.0 queued`). */
  dataReply?: string;
  /** Reply instead of the greeting (default `220 fake.example ESMTP`). */
  greeting?: string;
}

export interface ReceivedMessage {
  from: string;
  to: string[];
  /** The whole DATA section (headers and body), dot-unstuffed. */
  data: string;
}

export interface FakeSmtp {
  readonly port: number;
  readonly messages: ReceivedMessage[];
  /** Every command line the client sent, with AUTH payloads replaced by `[auth]`. */
  readonly commands: string[];
  /** The raw text of everything the client sent (including AUTH payloads), for "no secret leaked" assertions. */
  readonly wire: () => string;
  /** How many TCP connections were accepted. */
  readonly connections: () => number;
  close(): Promise<void>;
}

const b64 = (value: string) => Buffer.from(value).toString("base64");
const fromB64 = (value: string) => Buffer.from(value, "base64").toString("utf8");

export async function startFakeSmtp(options: FakeSmtpOptions = {}): Promise<FakeSmtp> {
  const messages: ReceivedMessage[] = [];
  const commands: string[] = [];
  let wire = "";
  let connections = 0;
  const sockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    if (options.behaviour === "silent") return;

    const say = (line: string) => socket.write(`${line}\r\n`);
    say(options.greeting ?? "220 fake.example ESMTP");

    let buffer = "";
    let inData = false;
    let data = "";
    let from = "";
    let to: string[] = [];
    let authStep: "none" | "plain" | "login-user" | "login-pass" = "none";
    let loginUser = "";

    const accept = (user: string, password: string) => {
      if (options.credentials && user === options.credentials.user && password === options.credentials.password) {
        say("235 2.7.0 authenticated");
      } else {
        say("535 5.7.8 authentication failed");
      }
    };

    const handleLine = (line: string) => {
      if (authStep === "plain") {
        authStep = "none";
        const [, user = "", password = ""] = fromB64(line).split("\0");
        return accept(user, password);
      }
      if (authStep === "login-user") {
        loginUser = fromB64(line);
        authStep = "login-pass";
        return say(`334 ${b64("Password:")}`);
      }
      if (authStep === "login-pass") {
        authStep = "none";
        return accept(loginUser, fromB64(line));
      }
      const upper = line.toUpperCase();
      commands.push(upper.startsWith("AUTH ") ? "AUTH [auth]" : line);
      if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
        const lines = ["250-fake.example", "250-8BITMIME", "250-SIZE 1048576"];
        if (options.credentials) lines.push("250-AUTH PLAIN LOGIN");
        lines.push("250 ENHANCEDSTATUSCODES");
        return lines.forEach(say);
      }
      if (upper.startsWith("AUTH PLAIN")) {
        const initial = line.slice("AUTH PLAIN".length).trim();
        if (initial) {
          const [, user = "", password = ""] = fromB64(initial).split("\0");
          return accept(user, password);
        }
        authStep = "plain";
        return say("334 ");
      }
      if (upper.startsWith("AUTH LOGIN")) {
        authStep = "login-user";
        return say(`334 ${b64("Username:")}`);
      }
      if (upper.startsWith("MAIL FROM:")) {
        from = line.slice("MAIL FROM:".length).replace(/[<>]/g, "").split(" ")[0] ?? "";
        to = [];
        return say(options.mailReply ?? "250 2.1.0 ok");
      }
      if (upper.startsWith("RCPT TO:")) {
        const reply = options.rcptReply ?? "250 2.1.5 ok";
        if (reply.startsWith("2")) to.push(line.slice("RCPT TO:".length).replace(/[<>]/g, "").split(" ")[0] ?? "");
        return say(reply);
      }
      if (upper === "DATA") {
        inData = true;
        data = "";
        return say("354 end with <CRLF>.<CRLF>");
      }
      if (upper === "RSET") return say("250 ok");
      if (upper === "NOOP") return say("250 ok");
      if (upper === "QUIT") {
        say("221 bye");
        return socket.end();
      }
      say("502 5.5.2 command not recognised");
    };

    socket.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      wire += text;
      buffer += text;
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) return;
          data = buffer.slice(0, end).replace(/^\.\./gm, ".");
          buffer = buffer.slice(end + 5);
          inData = false;
          const reply = options.dataReply ?? "250 2.0.0 queued";
          if (reply.startsWith("2")) messages.push({ from, to, data });
          say(reply);
          continue;
        }
        const nl = buffer.indexOf("\r\n");
        if (nl === -1) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        handleLine(line);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as net.AddressInfo).port;

  return {
    port,
    messages,
    commands,
    wire: () => wire,
    connections: () => connections,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** A port on which nothing listens (connection refused): bind, note the port, close. */
export async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
