/** Local convenience: runs the API and the worker together and stops both when either exits. */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const children = ['main.js', 'worker-main.js'].map((file) =>
  spawn(process.execPath, [fileURLToPath(new URL(file, import.meta.url))], { stdio: 'inherit' }),
);
const stop = () => children.forEach((child) => child.kill('SIGTERM'));
for (const child of children) {
  child.once('exit', (code) => {
    process.exitCode ||= code ?? 0;
    stop();
  });
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
