import { createFileRoute, isRedirect } from "@tanstack/react-router";
import { Row, Rows, Title } from "@/components/rows";
import { passkeyState, reportText } from "@/lib/approval-passkey";
import { getApprovalPasskeys } from "@/lib/server/console-fns";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/passkey")({
  head,
  // Display only: when it cannot be read, the page says it does not know. An ended session
  // still goes to sign-in.
  loader: () =>
    getApprovalPasskeys().catch((e: unknown) => {
      if (isRedirect(e)) throw e;
      return { engine: null, signer: null };
    }),
  component: Passkey,
});

// Which approval passkey the engine and the signer say they were deployed with. The value is
// offered once, when the console is set up (login.tsx); this page changes nothing.
function Passkey() {
  const reported = Route.useLoaderData();
  return (
    <section className="flex flex-col gap-6">
      <Title as="h1" state={passkeyState(reported.engine, reported.signer)}>
        审批通行密钥
      </Title>
      <Rows>
        <Row label="引擎" mono>
          {reportText(reported.engine)}
        </Row>
        <Row label="签名机" mono>
          {reportText(reported.signer)}
        </Row>
      </Rows>
    </section>
  );
}
