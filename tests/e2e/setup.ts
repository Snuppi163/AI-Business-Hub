import { startFixtureRuntime } from '../support/runtime'

export default async function setup() {
  const runtime = await startFixtureRuntime()
  process.env.ABH_E2E_ORIGIN = runtime.origin
  process.env.ABH_E2E_ACCESS_KEY = runtime.fixtures.owner.accessKey
  process.env.ABH_E2E_ORGANIZATION_ID = runtime.fixtures.owner.organizationId
  return () => runtime.dispose()
}
