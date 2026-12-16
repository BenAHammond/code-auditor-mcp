// Package scopes declares a constant named like one in package data.
package scopes

// liveOnly here filters by organization; package data's does not.
const liveOnly = "org_id = $1"

// Live returns the scope.
func Live() string { return liveOnly }
