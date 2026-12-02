import { register } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MOCK_SDK_URL = pathToFileURL(join(HERE, 'mock-sdk.mjs')).href;

const hookSource = `
const TARGET = ${JSON.stringify(MOCK_SDK_URL)};
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'sidecar_sdk') {
    return { url: TARGET, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`;

register(`data:text/javascript;base64,${Buffer.from(hookSource, 'utf8').toString('base64')}`, import.meta.url);
