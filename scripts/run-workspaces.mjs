import { spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'

import {
  getInternalDependencyNames,
  getWorkspacePackages,
  topologicallySortWorkspaces
} from './workspace-utils.mjs'

const [scriptName, ...flags] = process.argv.slice(2)

if (!scriptName) {
  throw new Error(
    'Usage: node scripts/run-workspaces.mjs <script> [--topological] [--concurrency=<n>]'
  )
}

const topological = flags.includes('--topological')
const concurrencyFlag = flags.find((flag) => flag.startsWith('--concurrency='))
const requestedConcurrency = Number.parseInt(
  concurrencyFlag?.split('=')[1] ?? process.env.BEACON_WORKSPACE_CONCURRENCY ?? '',
  10
)
const maxConcurrency =
  Number.isInteger(requestedConcurrency) && requestedConcurrency > 0
    ? requestedConcurrency
    : Math.max(1, Math.min(availableParallelism(), 4))

const allPackages = topological
  ? topologicallySortWorkspaces(getWorkspacePackages())
  : getWorkspacePackages()
const runnablePackages = allPackages.filter((pkg) => Boolean(pkg.manifest.scripts?.[scriptName]))

if (runnablePackages.length === 0) {
  process.exit(0)
}

const npmExecPath = process.env.npm_execpath

function runPackageScript(pkg) {
  return new Promise((resolve) => {
    const command = npmExecPath ? process.execPath : 'npm'
    const args = npmExecPath ? [npmExecPath, 'run', scriptName] : ['run', scriptName]
    // One package at a time streams its output, so a hung run shows where it stopped.
    // Parallel runs buffer each package and print it whole to keep logs readable.
    const streamOutput = maxConcurrency === 1
    const child = spawn(command, args, {
      cwd: pkg.directory,
      stdio: streamOutput ? 'inherit' : ['ignore', 'pipe', 'pipe'],
      env: process.env
    })

    const stdoutChunks = []
    const stderrChunks = []
    child.stdout?.on('data', (chunk) => stdoutChunks.push(chunk))
    child.stderr?.on('data', (chunk) => stderrChunks.push(chunk))

    child.on('error', (error) => {
      resolve({
        pkg,
        status: 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: `${Buffer.concat(stderrChunks).toString('utf8')}\n${error.message}`
      })
    })

    child.on('close', (code, signal) => {
      resolve({
        pkg,
        status: code ?? (signal ? 1 : 0),
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8')
      })
    })
  })
}

async function runParallel() {
  const runnableNames = new Set(runnablePackages.map((pkg) => pkg.manifest.name))
  const packageByName = new Map(runnablePackages.map((pkg) => [pkg.manifest.name, pkg]))
  const pendingDeps = new Map()
  const dependents = new Map()

  for (const pkg of runnablePackages) {
    const name = pkg.manifest.name
    const deps = topological ? getInternalDependencyNames(pkg.manifest, runnableNames) : []
    pendingDeps.set(name, deps.length)
    dependents.set(name, [])
  }

  if (topological) {
    for (const pkg of runnablePackages) {
      const name = pkg.manifest.name
      for (const dep of getInternalDependencyNames(pkg.manifest, runnableNames)) {
        dependents.get(dep).push(name)
      }
    }
  }

  const ready = runnablePackages
    .map((pkg) => pkg.manifest.name)
    .filter((name) => pendingDeps.get(name) === 0)

  let inFlight = 0
  let failedStatus = 0
  let completed = 0

  await new Promise((resolveDone) => {
    const schedule = () => {
      if (failedStatus !== 0 && inFlight === 0) {
        resolveDone()
        return
      }
      if (completed === runnablePackages.length) {
        resolveDone()
        return
      }
      while (failedStatus === 0 && inFlight < maxConcurrency && ready.length > 0) {
        const name = ready.shift()
        const pkg = packageByName.get(name)
        inFlight += 1
        runPackageScript(pkg).then((result) => {
          inFlight -= 1
          completed += 1
          if (result.stdout) process.stdout.write(result.stdout)
          if (result.stderr) process.stderr.write(result.stderr)

          if (result.status !== 0) {
            if (failedStatus === 0) {
              failedStatus = result.status
            }
          } else {
            for (const dependentName of dependents.get(name)) {
              const remaining = pendingDeps.get(dependentName) - 1
              pendingDeps.set(dependentName, remaining)
              if (remaining === 0) {
                ready.push(dependentName)
              }
            }
          }
          schedule()
        })
      }
    }

    schedule()
  })

  if (failedStatus !== 0) {
    process.exit(failedStatus)
  }
}

await runParallel()
