import { buttonPreset, defaultComponent, emptyDeck } from "../../src/types.ts";

export function sampleGuide() {
  const deck = emptyDeck();
  deck.width = 1000;
  deck.slides[0].components.push(
    { ...defaultComponent("container", 0, 0), id: "hero", width: 1000, height: 320, background: "#102252" },
    { ...defaultComponent("text", 40, 30), id: "headline", width: 450, height: 135, text: "Get more out of\nSample Workspace Pro.", html: "Get more out of<br><strong>Sample Workspace Pro.</strong>" },
    { ...buttonPreset(), id: "start", x: 280, y: 220, width: 160, background: "#fa0", fontSize: 18, border: "1px solid white" },
    { ...defaultComponent("container", 500, 30), id: "card", width: 460, height: 270 },
    { ...defaultComponent("text", 515, 55), id: "next", width: 330, text: "Before you start" },
    { ...defaultComponent("text", 515, 150), id: "detail", width: 420, text: "paste it into Sample Workspace Pro." },
  );
  return deck;
}
