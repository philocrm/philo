import { serve } from '@hono/node-server'
import { loadConfig, VERSION } from '@philo/server'
import { bootStandalone } from './standalone.ts'

const config = loadConfig()
const { app, onListening } = await bootStandalone(config)

serve({ fetch: app.fetch, port: config.port }, () => {
  console.log(`philo ${VERSION} (standalone: API, MCP and app) listening on port ${config.port}`)
  onListening()
  // The only place the agent surface is surfaced. A connector client pointed
  // here finds the authorization server from the 401 and registers itself;
  // Claude Code and scripts use an API key from Settings instead.
  console.log(`  mcp endpoint:    ${config.mcpUrl} (an API key from Settings, or OAuth for a connector)`)
})
