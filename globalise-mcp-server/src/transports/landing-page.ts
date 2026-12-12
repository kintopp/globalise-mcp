/**
 * Shown to a browser that opens / or /mcp. Kept as a string in a .ts module
 * because tsc copies no .html files into dist/ or the .mcpb bundle.
 */
export const LANDING_PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Globalise MCP</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 40rem; margin: 4rem auto; padding: 0 1.25rem; line-height: 1.55; color: #222; }
  h1 { font-size: 1.5rem; }
  a { color: #1a5fb4; }
</style>
</head>
<body>
<h1>Globalise MCP</h1>
<p>This is the web address of the Globalise MCP server. It lets AI assistants such as Claude and ChatGPT search and read the transcriptions of Dutch East India Company (VOC) records from the seventeenth and eighteenth centuries that the <a href="https://globalise.huygens.knaw.nl">GLOBALISE project</a> has published. With it, an assistant can find pages among some 4.8 million transcribed pages, show them next to the original scans, and consult finding aids and glossaries of historical trade goods, weights and measures. The address is meant to be added to an AI assistant as a connector, not opened in a browser. Instructions for installing it are on <a href="https://github.com/kintopp/globalise-mcp/">GitHub</a>.</p>
</body>
</html>
`;
