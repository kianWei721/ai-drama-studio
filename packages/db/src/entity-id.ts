import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function newEntityId(): string {
  let value = (BigInt(Date.now()) << 80n) | BigInt('0x' + randomBytes(10).toString('hex'));
  let id = '';
  for (let index = 0; index < 26; index += 1) {
    id = ALPHABET[Number(value & 31n)]! + id;
    value >>= 5n;
  }
  return id;
}
