// Resolves the signed-in caller to a user row and household. The household
// always comes from the database, never from the client.
//
// On a user's first call there is no row yet, so one is created in the single
// household. Cognito access tokens carry no email, so it is looked up once with
// AdminGetUser and checked against the same allowlist as the pre-sign-up trigger.
import { AdminGetUserCommand, CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from "aws-lambda";
import { param, type Db } from "./db.ts";
import { allowedEmails, requireEnv } from "./env.ts";
import { HttpError } from "./http.ts";

export interface Caller {
  userId: string;
  householdId: string;
  email: string;
  displayName: string | null;
}

const forbidden = (message: string) => new HttpError(403, "forbidden", message);

// Survives across invocations in a warm container; user rows never change household.
const cache = new Map<string, Caller>();
let cognito: CognitoIdentityProviderClient | undefined;

export async function resolveCaller(
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
  db: Db,
): Promise<Caller> {
  const claims = event.requestContext.authorizer.jwt.claims;
  const sub = typeof claims.sub === "string" ? claims.sub : undefined;
  if (!sub) throw new HttpError(401, "unauthorized", "Token has no subject");

  const cached = cache.get(sub);
  if (cached) return cached;

  const caller = (await findUser(db, sub)) ?? (await createUser(db, sub, claims));
  cache.set(sub, caller);
  return caller;
}

async function findUser(db: Db, sub: string): Promise<Caller | undefined> {
  const [row] = await db.query<{
    id: string;
    household_id: string;
    email: string;
    display_name: string | null;
  }>("SELECT id, household_id, email, display_name FROM users WHERE id = :id", [param.uuid("id", sub)]);
  return row && {
    userId: row.id,
    householdId: row.household_id,
    email: row.email,
    displayName: row.display_name,
  };
}

async function createUser(
  db: Db,
  sub: string,
  claims: Record<string, string | number | boolean | string[]>,
): Promise<Caller> {
  const username = typeof claims.username === "string" ? claims.username : sub;
  cognito ??= new CognitoIdentityProviderClient({});
  const user = await cognito.send(
    new AdminGetUserCommand({ UserPoolId: requireEnv("USER_POOL_ID"), Username: username }),
  );
  const attr = (name: string) => user.UserAttributes?.find((a) => a.Name === name)?.Value;
  const email = attr("email")?.toLowerCase();

  if (!email || !allowedEmails().has(email)) throw forbidden("This account is not allowed");

  const households = await db.query<{ id: string }>("SELECT id FROM households LIMIT 2");
  if (households.length !== 1) throw forbidden("Expected exactly one household");

  await db.query(
    `INSERT INTO users (id, household_id, email, display_name)
     VALUES (:id, :household, :email, :name)
     ON CONFLICT DO NOTHING`,
    [
      param.uuid("id", sub),
      param.uuid("household", households[0]!.id),
      param.text("email", email),
      param.text("name", attr("name") ?? attr("given_name") ?? null),
    ],
  );

  // A conflict on email means a different Cognito user already owns this address.
  const created = await findUser(db, sub);
  if (!created) throw forbidden("This email is already linked to another sign-in");
  return created;
}
