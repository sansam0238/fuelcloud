// Login goes through Amazon Cognito. Every API call carries the Cognito ID token,
// which we verify here (signature, expiry, audience) before touching any data.
import { CognitoJwtVerifier } from "aws-jwt-verify";
import { CognitoIdentityProviderClient, InitiateAuthCommand, RespondToAuthChallengeCommand } from "@aws-sdk/client-cognito-identity-provider";

let verifier = null;
let cognito = null;
let testVerify = null;
export function setTestVerifier(fn) { testVerify = fn; }

function getVerifier() {
  if (!verifier) {
    verifier = CognitoJwtVerifier.create({
      userPoolId: process.env.USER_POOL_ID, tokenUse: "id", clientId: process.env.CLIENT_ID
    });
  }
  return verifier;
}
const idp = () => (cognito ??= new CognitoIdentityProviderClient({}));

export class AuthError extends Error {}

// Returns { username, pumpId, role } or throws AuthError.
export async function authenticate(headers) {
  const h = headers?.authorization || headers?.Authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!token) throw new AuthError("Please log in");
  let claims;
  try {
    claims = testVerify ? await testVerify(token) : await getVerifier().verify(token);
  } catch {
    throw new AuthError("Session expired, please log in again");
  }
  const groups = claims["cognito:groups"] || [];
  const pumpId = claims["custom:pumpId"];
  if (!pumpId) throw new AuthError("This user is not linked to a pump (custom:pumpId missing)");
  return {
    username: claims["cognito:username"],
    pumpId,
    role: groups.includes("owner") ? "owner" : groups.includes("staff") ? "staff" : "none"
  };
}

function tokens(r) {
  if (r.ChallengeName) return { challenge: r.ChallengeName, session: r.Session };
  const a = r.AuthenticationResult;
  return { idToken: a.IdToken, refreshToken: a.RefreshToken, expiresIn: a.ExpiresIn };
}

export async function login(username, password) {
  const r = await idp().send(new InitiateAuthCommand({
    AuthFlow: "USER_PASSWORD_AUTH", ClientId: process.env.CLIENT_ID,
    AuthParameters: { USERNAME: username, PASSWORD: password }
  }));
  return tokens(r);
}

export async function refresh(refreshToken) {
  const r = await idp().send(new InitiateAuthCommand({
    AuthFlow: "REFRESH_TOKEN_AUTH", ClientId: process.env.CLIENT_ID,
    AuthParameters: { REFRESH_TOKEN: refreshToken }
  }));
  return { idToken: r.AuthenticationResult.IdToken, expiresIn: r.AuthenticationResult.ExpiresIn };
}

export async function setNewPassword(username, newPassword, session) {
  const r = await idp().send(new RespondToAuthChallengeCommand({
    ChallengeName: "NEW_PASSWORD_REQUIRED", ClientId: process.env.CLIENT_ID, Session: session,
    ChallengeResponses: { USERNAME: username, NEW_PASSWORD: newPassword }
  }));
  return tokens(r);
}
