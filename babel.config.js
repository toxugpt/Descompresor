module.exports = function (api) {
  api.cache(true);
  return {
    presets: ['babel-preset-expo'],
    plugins: [
      function disableRemoteZipCodecs({ types }) {
        return {
          visitor: {
            CallExpression(path, { filename }) {
              // Hermes cannot compile a dynamic import with a runtime module specifier.
              if (!filename?.replace(/\\/g, '/').endsWith('/@zip.js/zip.js/lib/core/codec-registry.js') ||
                  !types.isImport(path.node.callee)) return;

              path.replaceWith(types.callExpression(
                types.memberExpression(types.identifier('Promise'), types.identifier('reject')),
                [types.newExpression(types.identifier('Error'), [
                  types.stringLiteral('Descompresor utiliza solo los códecs ZIP incluidos en la app.'),
                ])]
              ));
            },
          },
        };
      },
    ],
  };
};
