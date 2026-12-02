export async function attach(
  container: any,
  { pluginDir }: { pluginDir: string },
) {
  container.state.set("archivistPluginRoot", pluginDir);

  const assistantsManager = container.feature("assistantsManager");
  await assistantsManager.addDiscoveryFolder(
    container.paths.resolve(pluginDir, "assistants"),
  );

  const skillsLibrary = container.feature("skillsLibrary");
  await skillsLibrary.addLocation(
    container.paths.resolve(pluginDir, "skills"),
    { persist: false },
  );
}
