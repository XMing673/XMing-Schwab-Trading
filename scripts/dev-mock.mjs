// Runs the gateway locally against the mock Schwab API, so the whole app can be tried
// in a browser without a brokerage account:  npm run dev:mock
//
// Password: "local dev password". Nothing here touches Schwab or real money.
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIENT_ID, CLIENT_SECRET, startMock } from '../test/mock-schwab.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = process.env.PORT ?? '8787';
const mock = await startMock({ ticks: true });

const vars = {
    SCHWAB_CLIENT_ID: CLIENT_ID,
    SCHWAB_CLIENT_SECRET: CLIENT_SECRET,
    ACCESS_PASSWORD: 'local dev password',
    SCHWAB_API_BASE: mock.origin,
    ONLY_READ: 'false',
    PUSH_WINDOW: 'always',
};
const args = ['wrangler', 'dev', '--port', port, '--ip', '127.0.0.1', '--persist-to', join(ROOT, '.wrangler', 'mock-state'), '--show-interactive-dev-session=false'];
for (const [key, value] of Object.entries(vars)) args.push('--var', `${key}:${value}`);

console.log(`mock Schwab API on ${mock.origin}`);
console.log(`open http://127.0.0.1:${port}  (password: "${vars.ACCESS_PASSWORD}")`);
const child = spawn('npx', args, { cwd: ROOT, stdio: 'inherit' });

const stop = async () => {
    child.kill('SIGTERM');
    await mock.close();
    process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
child.on('exit', stop);
