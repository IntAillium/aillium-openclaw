// A saved pairing code is not proof that the device remains authorised.
export async function connectionStatus(api) {
  const saved = await api.connection()
  if (!saved.paired) return { label: 'Not paired. Pair from your signed-in workspace.' }
  // Do not send a credential on opening Settings to an arbitrary API address.
  if (saved.api !== api.DEFAULT_API) return { label: 'Custom connection saved. Account not verified here.' }
  try {
    const context = await api.context({ signal: AbortSignal.timeout(5000), redirect: 'error' })
    const current = await api.connection()
    if (!current.paired || current.api !== saved.api || current.pairingCode !== saved.pairingCode) {
      return { label: 'Connection changed. Reopen Settings to check again.' }
    }
    if (!context?.user?.name || !context?.organisation) return { label: 'Pairing saved. Account could not be verified.' }
    return { label: 'Connected to AilliumOS', user: context.user.name, workspace: context.organisation, privacy: context.privacyMode }
  } catch (e) {
    if (e?.status === 401 || e?.status === 403) return { label: 'Pairing expired or revoked. Reconnect from AilliumOS.' }
    return { label: 'Pairing saved. AilliumOS could not be reached.' }
  }
}
