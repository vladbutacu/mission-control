import type { GoogleAccount } from "../../../shared/google-connectors.ts";
import { GmailVerification } from "./gmail-verification.js";
import { GooglePermissionAccess } from "./google-permission-access.js";

export function GmailReplyAccess({ account, refresh }: { account: GoogleAccount; refresh: () => Promise<void> }) {
  const path = "/api/connectors/google/accounts/" + encodeURIComponent(account.id) + "/reply";
  return <>
    <GooglePermissionAccess title="Gmail replies" path={path} connected={account.replyAccess === "connected"}
      grantLabel="Grant reply access" removeLabel="Remove reply access"
      explanation="Google will ask for permission to send mail from this account. You’ll review a test reply to yourself before enabling replies."
      grantError="Could not update reply access." checkError="Could not check reply access." refresh={refresh} />
    {account.replyAccess === "connected" && <GmailVerification key={account.id} account={account} path={path} refresh={refresh} />}
  </>;
}
