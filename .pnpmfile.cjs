const BETTER_AUTH_VERSION = '1.6.23'

module.exports = {
	hooks: {
		readPackage(pkg) {
			if (pkg.name !== 'better-auth') return pkg
			if (pkg.version !== BETTER_AUTH_VERSION) {
				throw new Error(`Review Better Auth package dependencies before migrating from ${BETTER_AUTH_VERSION}`)
			}
			delete pkg.dependencies?.['@better-auth/mongo-adapter']
			delete pkg.peerDependencies?.mongodb
			delete pkg.peerDependenciesMeta?.mongodb
			return pkg
		},
	},
}
