import { windowRef } from './MockWindow'

interface BeaconDebugSharedState {
  debug: boolean
  explicit: boolean
}

// Unversioned on purpose, like the logger key: all copies of beacon-core on the page share
// one debug flag. Only add fields to this shape.
const DEBUG_GLOBAL_SYMBOL = Symbol.for('@ecadlabs/beacon-sdk/debug-state')

const getSharedDebugState = (): BeaconDebugSharedState => {
  const host = globalThis as Record<symbol, BeaconDebugSharedState | undefined>
  if (!host[DEBUG_GLOBAL_SYMBOL]) {
    host[DEBUG_GLOBAL_SYMBOL] = {
      debug: windowRef.beaconSdkDebugEnabled ? true : false,
      explicit: false
    }
  }

  return host[DEBUG_GLOBAL_SYMBOL]
}

const initialDebug = windowRef.beaconSdkDebugEnabled ? true : false
const sharedDebugState = getSharedDebugState()
if (!sharedDebugState.explicit) {
  sharedDebugState.debug = initialDebug
}
if (sharedDebugState.debug) {
  // eslint-disable-next-line no-console
  console.log(
    '[BEACON]: Debug mode is ON (turned on either by the developer or a browser extension)'
  )
}

export const setDebugEnabled = (enabled: boolean): void => {
  const state = getSharedDebugState()
  state.debug = enabled
  state.explicit = true
}

export const getDebugEnabled = (): boolean => getSharedDebugState().debug
