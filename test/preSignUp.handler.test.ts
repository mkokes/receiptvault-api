import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock("@aws-sdk/client-cognito-identity-provider", async () => {
  const actual = await vi.importActual<
    typeof import("@aws-sdk/client-cognito-identity-provider")
  >("@aws-sdk/client-cognito-identity-provider");
  return {
    ...actual,
    CognitoIdentityProviderClient: class {
      send(...args: unknown[]) { return mocks.send(...args); }
    },
  };
});

let handler: (event: never) => Promise<unknown>;

beforeAll(async () => {
  vi.stubEnv("ALLOWED_EMAILS", "friend@example.com");
  ({ handler } = await import("../src/handlers/preSignUp.ts"));
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.send.mockResolvedValue({});
});

function event(
  triggerSource: string,
  email?: string,
  userName = "google-google-user-123",
) {
  return {
    triggerSource,
    userName,
    userPoolId: "pool-id",
    request: { userAttributes: email === undefined ? {} : { email } },
  } as never;
}

describe("pre-sign-up handler", () => {
  it("enforces ALLOWED_EMAILS case-insensitively and rejects missing or unlisted email", async () => {
    await expect(handler(event("PreSignUp_AdminCreateUser", " FRIEND@example.com "))).resolves.toBeDefined();
    await expect(handler(event("PreSignUp_AdminCreateUser"))).rejects.toThrow("not allowed");
    await expect(handler(event("PreSignUp_AdminCreateUser", "stranger@example.com"))).rejects.toThrow(
      "not allowed",
    );
  });

  it("allows allowlisted admin-created users without extra Cognito calls", async () => {
    const request = event("PreSignUp_AdminCreateUser", "friend@example.com");
    await expect(handler(request)).resolves.toBe(request);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("rejects unsupported external provider prefixes", async () => {
    await expect(
      handler(event("PreSignUp_ExternalProvider", "friend@example.com", "facebook_abc")),
    ).rejects.toThrow("Unsupported provider: facebook");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("links Google identity to an existing native user", async () => {
    mocks.send.mockResolvedValueOnce({
      Users: [{ Username: "native-user", UserStatus: "CONFIRMED" }],
    });
    const result = await handler(
      event("PreSignUp_ExternalProvider", "FRIEND@example.com", "google_google-subject"),
    );
    expect(result).toMatchObject({ triggerSource: "PreSignUp_ExternalProvider" });
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.send.mock.calls[0]?.[0].input.Filter).toContain("friend@example.com");
    expect(mocks.send.mock.calls[1]?.[0].input).toMatchObject({
      DestinationUser: { ProviderName: "Cognito", ProviderAttributeValue: "native-user" },
      SourceUser: {
        ProviderName: "Google",
        ProviderAttributeName: "Cognito_Subject",
        ProviderAttributeValue: "google-subject",
      },
    });
  });

  it("creates a passwordless native user before linking an external identity", async () => {
    mocks.send
      .mockResolvedValueOnce({ Users: [] })
      .mockResolvedValueOnce({ User: { Username: "friend@example.com" } })
      .mockResolvedValueOnce({});
    await handler(
      event("PreSignUp_ExternalProvider", "friend@example.com", "google_google-subject"),
    );
    expect(mocks.send).toHaveBeenCalledTimes(3);
    expect(mocks.send.mock.calls[1]?.[0].input).toMatchObject({
      Username: "friend@example.com",
      MessageAction: "SUPPRESS",
      UserAttributes: [
        { Name: "email", Value: "friend@example.com" },
        { Name: "email_verified", Value: "true" },
      ],
    });
    expect(mocks.send.mock.calls[2]?.[0].input.SourceUser.ProviderName).toBe("Google");
  });

  it("rejects unsupported trigger sources", async () => {
    await expect(handler(event("PreSignUp_SignUp", "friend@example.com"))).rejects.toThrow(
      "Sign-up is not available",
    );
  });
});
