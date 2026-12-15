import { writeFileSync } from "node:fs";
import { EDITING_GUIDE_MD, HTML_AUTHORING_GUIDE_MD } from "../src/model-guides.ts";

const refs = new URL("../skills/html-canvas-editor/references/", import.meta.url);
writeFileSync(new URL("editing-recipes.md", refs), EDITING_GUIDE_MD + "\n");
writeFileSync(new URL("interactive-html.md", refs), HTML_AUTHORING_GUIDE_MD + "\n");
