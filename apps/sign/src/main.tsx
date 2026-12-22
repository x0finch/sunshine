import "./styles.css";
import { applyLook, savedLook } from "@sunshine/kit/look";
import { createRoot } from "react-dom/client";
import { AddKey } from "./add-key.tsx";
import { Sign } from "./sign.tsx";

applyLook(savedLook());
createRoot(document.getElementById("root")!).render(
  location.hash === "#keys/add" ? <AddKey /> : <Sign />,
);
addEventListener("hashchange", () => location.reload());
