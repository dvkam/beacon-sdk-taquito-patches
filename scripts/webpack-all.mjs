import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const npmExecPath = process.env.npm_execpath
const targets = ['webpack:sdk', 'webpack:dapp', 'webpack:wallet']

function runTarget(target) {
  return new Promise((resolveResult) => {
    const command = npmExecPath ? process.execPath : 'npm'
    const args = npmExecPath ? [npmExecPath, 'run', target] : ['run', target]
    const child = spawn(command, args, {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env
    })
    const stdout = []
    const stderr = []
    child.stdout.on('data', (chunk) => stdout.push(chunk))
    child.stderr.on('data', (chunk) => stderr.push(chunk))
    child.on('error', (error) => {
      resolveResult({
        target,
        status: 1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: `${Buffer.concat(stderr).toString('utf8')}\n${error.message}`
      })
    })
    child.on('close', (code, signal) => {
      resolveResult({
        target,
        status: code ?? (signal ? 1 : 0),
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8')
      })
    })
  })
}

const results = await Promise.all(targets.map(runTarget))
let failedStatus = 0
for (const result of results) {
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.status !== 0 && failedStatus === 0) {
    failedStatus = result.status
  }
}

if (failedStatus !== 0) {
  process.exit(failedStatus)
}
