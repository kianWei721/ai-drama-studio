import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const env = { POSTGRES_PORT: '15432', REDIS_PORT: '16379', ...process.env };
const children = new Set();
let stopping = false;

function launch(command, args, cwd = root) {
  const child = spawn(command, args, { cwd, env, stdio: 'inherit', windowsHide: true });
  children.add(child);
  return new Promise((resolve, reject) => {
    child.once('error', (error) => {
      children.delete(child);
      reject(error);
    });
    child.once('exit', (code) => {
      children.delete(child);
      if (code === 0 || stopping) resolve();
      else reject(new Error(command + ' 退出，状态码 ' + code));
    });
  });
}

function stop() {
  stopping = true;
  for (const child of children) child.kill();
}

process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  await launch('docker', ['compose', '-f', 'deploy/docker-compose.yml', 'up', '-d', '--wait']);
  if (!stopping) await launch(process.execPath, [process.env.npm_execpath, 'run', 'build']);
  if (!stopping) {
    await Promise.race([
      launch(process.execPath, ['--use-env-proxy', 'apps/api/dist/main.js']),
      launch(process.execPath, ['--use-env-proxy', 'apps/worker/dist/main.js']),
      launch(process.execPath, ['../../node_modules/vite/bin/vite.js'], fileURLToPath(new URL('../../web/', import.meta.url))),
    ]);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  stop();
}
