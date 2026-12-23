// Stands in for tunnel-client in tests/alert-tunnel.test.ts. It connects to nothing: it notes how
// it was started in starts.jsonl beside the key, and answers the health checks as behaviour.txt says.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import http from 'node:http';

const args = process.argv.slice(2);
const value = (flag) => args[args.indexOf(flag) + 1];
const behaviour = () => (existsSync('behaviour.txt') ? readFileSync('behaviour.txt', 'utf8') : 'ready');

appendFileSync('starts.jsonl', `${JSON.stringify({ pid: process.pid, at: Date.now(), args, env: Object.keys(process.env) })}\n`);
if (behaviour() === 'crash') process.exit(3);
const [host, port] = value('--health.listen-addr').split(':');
http
  .createServer((request, response) => {
    const down = behaviour() === 'sick' || (request.url === '/readyz' && behaviour() === 'connecting');
    response.statusCode = down ? 503 : 200;
    response.end();
  })
  .listen(Number(port), host);
