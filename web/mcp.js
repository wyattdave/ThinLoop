import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Only the user's server-side config supplies executables, never a prompt or a project file.
async function withServer(servers, name, cwd, fn) {
  const config = Object.hasOwn(servers, name) && servers[name];
  if (!config?.command) throw new Error(`Unknown MCP server: ${name}`);
  const client = new Client({ name: 'thinloop', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: config.command, args: config.args ?? [], cwd, stderr: 'ignore' }));
    return await fn(client);
  } finally { await client.close(); }
}

export async function mcpCatalog(servers, cwd) {
  const lines = await Promise.all(Object.keys(servers).map(name => withServer(servers, name, cwd, async client => {
    const capabilities = client.getServerCapabilities();
    const items = [name];
    if (capabilities.prompts) {
      const { prompts } = await client.listPrompts();
      items.push(...prompts.map(p => `/${name}:${p.name} ${p.arguments?.length ? JSON.stringify(Object.fromEntries(p.arguments.map(a => [a.name, '…']))) : ''}`));
    }
    if (capabilities.resources) {
      const { resources } = await client.listResources();
      items.push(...resources.map(r => `@mcp:${name}:${r.uri}`));
    }
    return items.join('\n');
  }).catch(error => `${name}: ${error.message}`)));
  return lines.join('\n\n') || 'No MCP servers configured.';
}

export function mcpPrompt(servers, cwd, name, prompt, args) {
  return withServer(servers, name, cwd, async client => {
    const result = await client.getPrompt({ name: prompt, arguments: args });
    return result.messages.filter(m => m.content.type === 'text').map(m => m.content.text).join('\n').slice(0, 65536);
  });
}

export function mcpResource(servers, cwd, name, uri) {
  return withServer(servers, name, cwd, async client => {
    const result = await client.readResource({ uri });
    return result.contents.map(item => item.text || '[Binary resource]').join('\n').slice(0, 65536);
  });
}
