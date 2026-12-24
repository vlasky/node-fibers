// The local upstream that the soak server's outbound fetch() calls: delayed JSON, chunked
// JSON, 503s, malformed bodies and a stall that the caller aborts with a timeout.
import { createServer } from "node:http";

export function startUpstream() {
	const stats = { requests: 0 };
	const sockets = new Set();
	const server = createServer((req, res) => {
		stats.requests++;
		const url = new URL(req.url, "http://localhost");
		const token = url.searchParams.get("token");
		const json = (status, body) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		switch (url.pathname) {
			case "/echo": {
				const delay = Number(url.searchParams.get("delay") ?? 0);
				setTimeout(() => json(200, { token }), delay);
				return;
			}
			case "/chunked": {
				res.writeHead(200, { "content-type": "application/json" });
				const text = JSON.stringify({ token, parts: 5, pad: "x".repeat(2000) });
				const size = Math.ceil(text.length / 5);
				let i = 0;
				const next = () => {
					if (i >= 5) return res.end();
					res.write(text.slice(i * size, (i + 1) * size));
					i++;
					setTimeout(next, 3);
				};
				next();
				return;
			}
			case "/status503":
				json(503, { token, error: "unavailable" });
				return;
			case "/malformed":
				res.writeHead(200, { "content-type": "application/json" });
				res.end(`{"token": "${token}", broken`);
				return;
			case "/stall": {
				const timer = setTimeout(() => json(200, { token, late: true }), 3000);
				res.on("close", () => clearTimeout(timer));
				return;
			}
			default:
				json(404, { error: "not found" });
		}
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			resolve({
				url: `http://127.0.0.1:${server.address().port}`,
				stats,
				close() {
					for (const socket of sockets) socket.destroy();
					server.close();
				},
			});
		});
	});
}
