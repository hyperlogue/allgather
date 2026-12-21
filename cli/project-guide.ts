import type { Block } from "@blocknote/core";
import type { ProjectGuide } from "../shared/contracts.ts";
import type { Client } from "./client.ts";
import { checkoutRemoteUrls } from "./publisher-remote.ts";

function inline(content: Extract<Block, { type: "paragraph" }>["content"]) {
  return content
    .map((item) => {
      if (item.type === "text") return item.text;
      const label = item.content.map((part) => part.text).join("");
      return label ? `[${label}](${item.href})` : item.href;
    })
    .join("");
}

function blockText(block: Block, number: number) {
  switch (block.type) {
    case "heading":
      return `${"#".repeat(block.props.level)} ${inline(block.content)}`;
    case "bulletListItem":
    case "toggleListItem":
      return `- ${inline(block.content)}`;
    case "numberedListItem":
      return `${number}. ${inline(block.content)}`;
    case "checkListItem":
      return `- [${block.props.checked ? "x" : " "}] ${inline(block.content)}`;
    case "quote":
      return `> ${inline(block.content).replaceAll("\n", "\n> ")}`;
    case "codeBlock":
      return `\`\`\`${block.props.language}\n${inline(block.content)}\n\`\`\``;
    case "divider":
      return "---";
    case "table":
      return block.content.rows
        .map(({ cells }) =>
          cells.map((cell) => inline(Array.isArray(cell) ? cell : cell.content)).join(" | "),
        )
        .join("\n");
    case "audio":
    case "video":
    case "file":
    case "image": {
      const { caption, name, url } = block.props;
      return `[${caption || name || block.type}](${url})`;
    }
    case "paragraph":
      return inline(block.content);
  }
}

function pageText(blocks: Block[], indent = "") {
  const lines: string[] = [];
  let number = 0;
  for (const block of blocks) {
    number = block.type === "numberedListItem" ? (block.props.start ?? number + 1) : 0;
    const body = blockText(block, number);
    lines.push(indent + body.replaceAll("\n", `\n${indent}`));
    if (block.children.length) lines.push(pageText(block.children, `${indent}  `));
  }
  return lines.join("\n");
}

function formatGuide(guide: ProjectGuide, origin: string) {
  const [first] = guide.blocks;
  const repeatsName =
    first?.type === "heading" &&
    first.props.level === 1 &&
    !first.children.length &&
    first.content.every((item) => item.type === "text") &&
    inline(first.content) === guide.name;
  return [
    `# ${guide.name} (${guide.slug}) · ${guide.project_id}`,
    `README · ${guide.readme_doc_id} · revision ${guide.revision}`,
    `${origin}/?view=library&doc=${encodeURIComponent(guide.readme_doc_id)}`,
    "",
    pageText(repeatsName ? guide.blocks.slice(1) : guide.blocks).trim() || "(Empty README)",
  ]
    .join("\n")
    .replace(/(?![\n\t])\p{Cc}/gu, "");
}

export async function projectGuide(client: Client, json: boolean) {
  const remote_urls = await checkoutRemoteUrls(process.cwd());
  const guides = remote_urls.length
    ? await client.call<ProjectGuide[]>("projects_guide", { remote_urls })
    : [];
  if (json) console.log(JSON.stringify(guides));
  else if (!remote_urls.length) console.log("This checkout has no supported Git fetch URLs.");
  else if (!guides.length) console.log("No linked project READMEs found for this checkout.");
  else console.log(guides.map((guide) => formatGuide(guide, client.url)).join("\n\n---\n\n"));
}
