// What stands in for the app when it cannot be had. The app is not there, so it asks by itself,
// and the first answer brings the app back.
import { followLook } from "@sunshine/kit/look";
import { createRoot } from "react-dom/client";
import { Running, useStateOf } from "@/machine";
import { Away } from "@/parts/away";

const start = new Running("app_start", {
  ask: () => void look().then((there) => !there && start.send("NO_ANSWER")),
});
/** A phone says that it is online before anything can be reached, so a file is asked for. */
async function look(): Promise<boolean> {
  const there = await fetch("/app.webmanifest", { method: "HEAD", cache: "no-store" }).then(
    () => true,
    () => false,
  );
  if (there && start.state !== "shown") {
    start.send("ANSWERED", { page_named: true });
    location.reload();
  }
  return there;
}
function Offline() {
  const state = useStateOf(start);
  return <Away trying={state !== "unreachable"} again={() => start.send("AGAIN")} />;
}
followLook();
start.send("NO_ANSWER");
// It says that it tries only to who pressed; by itself it does so without a word.
setInterval(() => !document.hidden && void look(), 3000);
createRoot(document.getElementById("root")!).render(<Offline />);
