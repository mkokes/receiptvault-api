// Cognito pre-sign-up trigger. Only allowlisted emails may get an account, and
// a Google sign-in is linked to the person's native Cognito user so each person
// keeps one Cognito ID (sub) no matter how they sign in.
//
// Cognito quirk: when a Google identity is linked here, that first Google
// sign-in still fails once ("Already found an entry for username"); signing in
// again works and uses the linked user from then on.
import {
  AdminCreateUserCommand,
  AdminLinkProviderForUserCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import type { PreSignUpTriggerEvent } from "aws-lambda";
import { allowedEmails } from "../lib/env.ts";

const cognito = new CognitoIdentityProviderClient({});

/** Cognito lowercases the provider prefix in usernames ("google_123"); linking needs the IdP's name. */
const PROVIDER_NAMES: Record<string, string> = { google: "Google" };

export async function handler(event: PreSignUpTriggerEvent): Promise<PreSignUpTriggerEvent> {
  const email = event.request.userAttributes.email?.trim().toLowerCase();
  if (!email || !allowedEmails().has(email)) {
    throw new Error("This email is not allowed to sign in");
  }

  switch (event.triggerSource) {
    case "PreSignUp_AdminCreateUser":
      return event;

    case "PreSignUp_ExternalProvider": {
      const [prefix, providerUserId] = splitOnce(event.userName, "_");
      const providerName = PROVIDER_NAMES[prefix];
      if (!providerName || !providerUserId) throw new Error(`Unsupported provider: ${prefix}`);

      const nativeUsername =
        (await findNativeUser(event.userPoolId, email)) ??
        (await createNativeUser(event.userPoolId, email));

      await cognito.send(
        new AdminLinkProviderForUserCommand({
          UserPoolId: event.userPoolId,
          DestinationUser: { ProviderName: "Cognito", ProviderAttributeValue: nativeUsername },
          SourceUser: {
            ProviderName: providerName,
            ProviderAttributeName: "Cognito_Subject",
            ProviderAttributeValue: providerUserId,
          },
        }),
      );
      return event;
    }

    default:
      // Self sign-up is disabled in the user pool; reject it here too.
      throw new Error("Sign-up is not available");
  }
}

async function findNativeUser(userPoolId: string, email: string): Promise<string | undefined> {
  const { Users = [] } = await cognito.send(
    new ListUsersCommand({ UserPoolId: userPoolId, Filter: `email = "${email.replace(/"/g, "")}"` }),
  );
  return Users.find((u) => u.UserStatus !== "EXTERNAL_PROVIDER")?.Username;
}

/** Creates a passwordless native user for someone whose first sign-in is with Google. */
async function createNativeUser(userPoolId: string, email: string): Promise<string> {
  const { User } = await cognito.send(
    new AdminCreateUserCommand({
      UserPoolId: userPoolId,
      Username: email,
      MessageAction: "SUPPRESS",
      UserAttributes: [
        { Name: "email", Value: email },
        { Name: "email_verified", Value: "true" },
      ],
    }),
  );
  if (!User?.Username) throw new Error("AdminCreateUser returned no user");
  return User.Username;
}

function splitOnce(value: string, separator: string): [string, string] {
  const i = value.indexOf(separator);
  return i < 0 ? [value.toLowerCase(), ""] : [value.slice(0, i).toLowerCase(), value.slice(i + 1)];
}
