import { createInterface } from 'node:readline';
import { publicError } from './errors.js';

// One private duplex pipe, owned by the Rust host. No local server, remote
// URLs, runtime flags or credentials passed as command line arguments.
export async function serve(service) {
  process.umask(0o077);
  let closing, lines;
  function close() {
    if (closing) return closing;
    lines?.close();
    process.stdin.destroy();
    setTimeout(() => process.exit(1), 32000).unref();
    return closing = service.shutdown().catch(() => { process.exitCode = 1; });
  }
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
  process.stdout.once('error', close);
  try {
    await service.init();
    lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of lines) {
      if (closing) break;
      let reply;
      try {
        if (line.length > 300000) throw new Error('size');
        const { op, data } = JSON.parse(line);
        reply = { result: await service.command(op, data) };
      } catch (error) { reply = { error: publicError(error) }; }
      if (!closing) process.stdout.write(JSON.stringify(reply) + '\n');
    }
  } catch { process.exitCode = 1; }
  finally { await close(); }
}
