import { z } from 'zod';

export const authToken = z.string().regex(/^[\w-]{43}$/);
const base64url = z.string().regex(/^[\w-]+$/);
const publicKey = {
  id: base64url,
  rawId: base64url,
  type: z.literal('public-key'),
  clientExtensionResults: z.object({})
};
export const registration = z.object({
  token: authToken,
  challengeId: authToken,
  response: z.object({
    ...publicKey,
    response: z.object({
      clientDataJSON: base64url, attestationObject: base64url,
      transports: z.array(z.string().max(32)).max(10).optional()
    })
  })
});
const assertion = z.object({
  ...publicKey,
  response: z.object({
    clientDataJSON: base64url, authenticatorData: base64url, signature: base64url, userHandle: base64url.optional()
  })
});
export const stepUp = z.object({ challengeId: authToken, response: assertion });
export const login = stepUp.extend({ flowToken: authToken });
