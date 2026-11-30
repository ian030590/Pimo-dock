import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';

const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest();
const asBase64 = (value: Uint8Array) => Buffer.from(value).toString('base64url');

export class SoftwareAuthenticator {
  private credentials = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  private id = randomBytes(32);
  private counter = 0;

  private clientData(type: string, challenge: string, origin: string) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  private authData(rpId: string, flags: number, counter: number) {
    const data = Buffer.alloc(37);
    digest(rpId).copy(data);
    data[32] = flags;
    data.writeUInt32BE(counter, 33);
    return data;
  }

  registration(challenge: string, origin: string, rpId: string, flags = 0x45) {
    const { x, y } = this.credentials.publicKey.export({ format: 'jwk' });
    const cose = isoCBOR.encode(new Map<number, number | Buffer>([
      [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x!, 'base64url')], [-3, Buffer.from(y!, 'base64url')]
    ]));
    const credentialIdLength = Buffer.alloc(2);
    credentialIdLength.writeUInt16BE(this.id.length);
    const authData = Buffer.concat([this.authData(rpId, flags, 0), Buffer.alloc(16), credentialIdLength, this.id, cose]);
    const attestation = isoCBOR.encode(new Map<string, string | Buffer | Map<string, string>>([
      ['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]
    ]));
    return {
      id: asBase64(this.id), rawId: asBase64(this.id), type: 'public-key' as const,
      clientExtensionResults: {},
      response: { clientDataJSON: asBase64(this.clientData('webauthn.create', challenge, origin)),
        attestationObject: asBase64(attestation), transports: ['internal'] }
    };
  }

  assertion(challenge: string, origin: string, rpId: string, counter = ++this.counter, flags = 0x05) {
    const clientData = this.clientData('webauthn.get', challenge, origin);
    const authData = this.authData(rpId, flags, counter);
    const signature = sign('sha256', Buffer.concat([authData, digest(clientData)]), this.credentials.privateKey);
    return {
      id: asBase64(this.id), rawId: asBase64(this.id), type: 'public-key' as const,
      clientExtensionResults: {},
      response: { clientDataJSON: asBase64(clientData), authenticatorData: asBase64(authData), signature: asBase64(signature) }
    };
  }
}
