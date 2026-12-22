import "./styles.css";
import { applyLook, LOOKS, savedLook } from "@sunshine/kit/look";
import { createRoot } from "react-dom/client";
import { AddKey } from "./add-key.tsx";
import { Sign } from "./sign.tsx";

// The console says which look it has: this site cannot read what that one stored.
const given = new URLSearchParams(location.search).get("look");
applyLook(LOOKS.find(([k]) => k === given)?.[0] ?? savedLook());
createRoot(document.getElementById("root")!).render(
  location.hash === "#keys/add" ? <AddKey /> : <Sign />,
);
addEventListener("hashchange", () => location.reload());
