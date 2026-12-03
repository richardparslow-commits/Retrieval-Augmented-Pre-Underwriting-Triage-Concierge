import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function read(relative: string): string {
  return fs.readFileSync(path.join(root, relative), 'utf8')
}

function exists(relative: string): boolean {
  return fs.existsSync(path.join(root, relative))
}

const packageJson = JSON.parse(read('package.json')) as {
  scripts: Record<string, string>
  dependencies: Record<string, string>
  devDependencies: Record<string, string>
}

describe('environment and secrets hygiene (RATC-007)', () => {
  it('.gitignore ignores env files, coverage and vitest cache but keeps .env.example', () => {
    const gitignore = read('.gitignore')
    for (const pattern of ['.env', '.env.*', '*.env.*', '*.local', 'coverage/', '.vitest/', '!.env.example']) {
      expect(gitignore.split('\n').map((line) => line.trim())).toContain(pattern)
    }
  })

  it('.env.example documents every required key with placeholders only', () => {
    const example = read('.env.example')
    for (const key of [
      'OPENAI_API_KEY', 'OPENAI_COMPATIBLE_URL', 'OPENAI_MODEL', 'CRM_WEBHOOK_URL', 'CRM_WEBHOOK_SECRET',
      'SESSION_SIGNING_SECRET', 'ALLOWED_ORIGINS', 'INTAKE_LOCKED', 'VITE_INTAKE_LOCKED', 'VITE_SCHEDULING_URL',
    ]) {
      expect(example).toContain(`${key}=`)
    }
    expect(example).not.toMatch(/sk-[A-Za-z0-9]{12,}/)
    expect(example).not.toMatch(/Bearer\s+[A-Za-z0-9]{12,}/)
    expect(example).not.toMatch(/SESSION_SIGNING_SECRET=[A-Za-z0-9]{24,}/)
  })

  it('no real .env file is committed', () => {
    const tracked = fs.readdirSync(root).filter((name) => /^\.env/.test(name) && name !== '.env.example')
    expect(tracked).toEqual([])
  })
})

describe('supply chain pins (RATC-005, RATC-010)', () => {
  it('every dependency and devDependency is pinned to an exact version', () => {
    const all = { ...packageJson.dependencies, ...packageJson.devDependencies }
    for (const [name, version] of Object.entries(all)) {
      expect(version, `${name} must be an exact pin`).toMatch(/^\d/)
      expect(version, `${name} must not use a range`).not.toMatch(/[~^*|<> ]/)
    }
  })

  it('vite is at the patched 6.4.6 release or newer', () => {
    const version = packageJson.devDependencies.vite
    const [major, minor, patch] = version.split('.').map(Number)
    expect(major).toBe(6)
    expect(minor).toBeGreaterThanOrEqual(4)
    expect(patch).toBeGreaterThanOrEqual(6)
  })

  it('the toolchain exposes typecheck, lint and test scripts', () => {
    for (const script of ['typecheck', 'lint', 'test', 'test:routes']) {
      expect(typeof packageJson.scripts[script]).toBe('string')
    }
    expect(packageJson.scripts.typecheck).toContain('tsc')
    expect(packageJson.scripts.lint).toContain('eslint')
  })

  it('the Vite dev server is limited to the widget entry and its sources', () => {
    const viteConfig = read('vite.config.ts')
    expect(viteConfig).toContain('server:')
    expect(viteConfig).toContain('strict: true')
    expect(viteConfig).toContain("allow: ['index.html', 'src']")
  })
})

describe('CI gates (RATC-009)', () => {
  const ci = read('.github/workflows/ci.yml')

  it('uses SHA-pinned actions with a version comment', () => {
    expect(ci).toContain('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1')
    expect(ci).toContain('actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0')
    expect(ci).not.toMatch(/uses: actions\/[a-z-]+@v\d/) 
    expect(ci).toContain('persist-credentials: false')
    expect(ci).toContain('node-version: "22"')
  })

  it('runs on pull requests and main with least privilege', () => {
    expect(ci).toContain('pull_request:')
    expect(ci).toContain('branches: [main]')
    expect(ci).toContain('permissions:')
    expect(ci).toContain('contents: read')
  })

  it('gates on install, audit, typecheck, lint, both test suites and the build', () => {
    for (const command of [
      'npm ci --ignore-scripts',
      'npm audit --audit-level=high',
      'npm run typecheck',
      'npm run lint',
      'npm test',
      'node --test test/*.test.mjs',
      'npm run build',
    ]) {
      expect(ci).toContain(command)
    }
  })
})

describe('merged Concierge behavior is not regressed', () => {
  it('keeps the bounded JSON reader and uses it on both routes', () => {
    expect(exists('server/readBoundedJson.ts')).toBe(true)
    expect(read('server/chatRoute.ts')).toContain("from './readBoundedJson.ts'")
    expect(read('server/webhookRoute.ts')).toContain("from './readBoundedJson.ts'")
    expect(read('server/readBoundedJson.ts')).toContain('Payload too large')
  })

  it('keeps the node:test route suites and the coverage workflow', () => {
    for (const file of ['test/chatRoute.test.mjs', 'test/webhookRoute.test.mjs', 'test/readBoundedJson.test.mjs']) {
      expect(exists(file), `${file} must stay`).toBe(true)
    }
    const coverage = read('.github/workflows/concierge-coverage.yml')
    expect(coverage).toContain('Concierge route coverage')
    expect(coverage).toContain('node --test --experimental-test-coverage')
    expect(coverage).toContain('coverage/lcov.info')
  })

  it('keeps the single-flight handoff guard and the intake/model history separation', () => {
    const widget = read('src/ChatWidget.tsx')
    expect(widget).toContain('handoffLocked')
    expect(widget).toContain('educationHistory')
    expect(widget).toContain('Only educational exchanges belong in the model transcript')
  })

  it('keeps the HTTPS-only outbound guards and the TCPA/plausible-DOB validators', () => {
    expect(read('server/chatRoute.ts')).toContain("endpoint.protocol !== 'https:'")
    expect(read('server/webhookRoute.ts')).toContain("destination.protocol !== 'https:'")
    expect(read('server/webhookRoute.ts')).toContain('tcpa_consent_granted')
    expect(read('src/useUnderwritingState.ts')).toContain('isPlausibleDateOfBirth')
    expect(read('src/ChatAPI.ts')).toContain('Never assert TCPA consent')
  })

  it('renders no raw HTML and keeps PHI out of browser storage', () => {
    const sources = ['src/ChatWidget.tsx', 'src/ChatAPI.ts', 'src/useUnderwritingState.ts', 'src/main.tsx', 'src/ErrorBoundary.tsx']
    for (const file of sources) {
      // Comments document intent; only executable lines are checked here.
      const code = read(file).replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((line) => !/^\s*(\/\/|\*)/.test(line)).join('\n')
      expect(code).not.toContain('dangerouslySetInnerHTML')
      expect(code).not.toMatch(/localStorage|sessionStorage/)
    }
  })
})
