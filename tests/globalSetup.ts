import { existsSync } from 'node:fs';
import { execSync } from 'node:child_process';

/** The server serves the built client in non-dev mode, so make sure dist/ exists before tests start. */
export default function setup() {
  if (!existsSync('dist/index.html')) {
    execSync('npx vite build', { stdio: 'ignore' });
  }
}