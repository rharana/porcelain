import { readFile } from 'node:fs/promises';

/**
 * Secret references keep secret material out of config bodies:
 *   env:NAME        read process.env.NAME
 *   file:/path      read file contents (trimmed)
 *   ssm:/param/name read an SSM parameter (SecureString supported)
 *   literal:value   inline value (tests and local experiments only)
 */

const cache = new Map<string, string>();

export function clearSecretCache(): void {
  cache.clear();
}

export async function resolveSecretRef(ref: string): Promise<string> {
  const hit = cache.get(ref);
  if (hit !== undefined) return hit;

  let value: string;
  if (ref.startsWith('env:')) {
    const name = ref.slice(4);
    const v = process.env[name];
    if (v === undefined) throw new Error(`secret ref ${ref}: environment variable ${name} is not set`);
    value = v;
  } else if (ref.startsWith('file:')) {
    value = (await readFile(ref.slice(5), 'utf8')).trim();
  } else if (ref.startsWith('ssm:')) {
    value = await readSsmParameter(ref.slice(4));
  } else if (ref.startsWith('literal:')) {
    value = ref.slice(8);
  } else {
    throw new Error(`secret ref "${ref}" must start with env:, file:, ssm: or literal:`);
  }
  cache.set(ref, value);
  return value;
}

async function readSsmParameter(name: string): Promise<string> {
  // Dynamic import: the AWS SDK is provided by the Lambda runtime and is not
  // part of the container image.
  const { SSMClient, GetParameterCommand } = await import('@aws-sdk/client-ssm');
  const client = new SSMClient({});
  const out = await client.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
  const v = out.Parameter?.Value;
  if (v === undefined) throw new Error(`SSM parameter ${name} has no value`);
  return v;
}
