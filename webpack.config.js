const path = require('path')
const webpack = require('webpack')

module.exports = {
  output: {
    path: path.resolve(__dirname, 'dist'),
    library: 'beacon',
    libraryTarget: 'umd'
  },
  resolve: {
    fallback: {
      crypto: false,
      fs: false,
      stream: require.resolve('stream-browserify')
    }
  },
  // The CDN bundles build in development mode, so process.env.NODE_ENV would select
  // the development builds of react, react-dom and scheduler. Use the production builds.
  optimization: {
    nodeEnv: 'production'
  },
  plugins: [
    new webpack.ProvidePlugin({
      Buffer: ['buffer', 'Buffer']
    })
  ]
}
