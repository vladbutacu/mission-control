import type { GoogleAccount } from "../../../shared/google-connectors.ts";
import { GooglePermissionAccess } from "./google-permission-access.js";

export function CalendarMoveAccess({ account, refresh }: { account: GoogleAccount; refresh: () => Promise<void> }) {
  return <GooglePermissionAccess title="Calendar event moves"
    path={"/api/connectors/google/accounts/" + encodeURIComponent(account.id) + "/calendar-move"}
    connected={account.calendarMoveAccess === "connected"}
    grantLabel="Grant Calendar write access" removeLabel="Remove Calendar write access"
    explanation="Google grants this app permission to update events across your calendars. Sam still asks you to confirm each displayed move."
    grantError="Could not update Calendar access." checkError="Could not check Calendar access." refresh={refresh} />;
}
