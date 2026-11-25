import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.lang.reflect.InvocationTargetException;
import java.net.InetSocketAddress;
import java.net.URL;
import java.net.URLClassLoader;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.Set;
import java.util.TreeMap;
import java.util.regex.Pattern;
import tlc2.tool.Action;
import tlc2.tool.StateVec;
import tlc2.tool.TLCState;
import tlc2.tool.impl.FastTool;
import tlc2.util.Context;
import tlc2.value.IValue;
import tlc2.value.impl.BoolValue;
import tlc2.value.impl.Enumerable;
import tlc2.value.impl.FcnLambdaValue;
import tlc2.value.impl.FcnRcdValue;
import tlc2.value.impl.IntValue;
import tlc2.value.impl.IntervalValue;
import tlc2.value.impl.ModelValue;
import tlc2.value.impl.RecordValue;
import tlc2.value.impl.SetEnumValue;
import tlc2.value.impl.StringValue;
import tlc2.value.impl.TupleValue;
import tlc2.value.impl.Value;
import tlc2.value.impl.ValueEnumeration;
import util.SimpleFilenameToStream;
import util.UniqueString;

/**
 * Model-agnostic interactive single-step TLC server over tla2tools.jar.
 * Zero spec-specific action names live here: weights and BFS filters come from callers,
 * and every state/invariant/transition comes straight from TLC's FastTool.
 */
public final class TlcStepper {

  private static final Set<String> EXHIBIT_MODELS = Set.of(
      "HostWorld", "DocumentIdentity", "DocumentIdentityConsumer", "SdkQueueLadder",
      "WorkCommit", "WorkLineage", "ShellReadings");
  private static final Pattern AUDIENCE_TAG =
      Pattern.compile("^\\s*\\\\\\*\\s*@audience\\s+(exhibit|dev-internal)\\s*$");
  private static final Pattern MODULE_NAME = Pattern.compile("[A-Za-z0-9_-]+");

  private static final class ModelEntry {
    final String id;
    final String group;
    final String name;
    final String audience;
    final Path dir;
    final Path tlaPath;
    final List<String> cfgs;

    ModelEntry(String id, String group, String name, String audience, Path dir, Path tlaPath, List<String> cfgs) {
      this.id = id;
      this.group = group;
      this.name = name;
      this.audience = audience;
      this.dir = dir;
      this.tlaPath = tlaPath;
      this.cfgs = cfgs;
    }
  }

  private final List<ModelEntry> catalog = new ArrayList<>();
  private final Map<String, ModelEntry> byId = new LinkedHashMap<>();
  private final Map<String, Path> modelDirs = new LinkedHashMap<>();
  private final Random rng = new Random(42);

  private ModelEntry currentModel;
  private String currentCfg;
  private int currentInitIndex;
  private long loadedMtime;
  private WorkerSession session;

  private static final class TlcClassLoader extends URLClassLoader {
    private static final String WORKER = TlcStepper.class.getName() + "$TlcWorker";

    TlcClassLoader(URL[] classpath) {
      super(classpath, TlcStepper.class.getClassLoader());
    }

    @Override
    protected synchronized Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
      // TLC intern tables and other mutable statics must belong to one model load.
      if (name.equals(WORKER) || name.startsWith(WORKER + "$")
          || name.startsWith("tlc2.") || name.startsWith("tla2sany.")
          || name.startsWith("util.") || name.startsWith("pcal.")) {
        Class<?> type = findLoadedClass(name);
        if (type == null) type = findClass(name);
        if (resolve) resolveClass(type);
        return type;
      }
      return super.loadClass(name, resolve);
    }
  }

  private record WorkerSession(TlcClassLoader loader, Object worker) implements AutoCloseable {
    @SuppressWarnings("unchecked")
    Map<String, Object> call(String method, Class<?>[] parameterTypes, Object... args) throws Exception {
      try {
        return (Map<String, Object>) worker.getClass().getMethod(method, parameterTypes).invoke(worker, args);
      } catch (InvocationTargetException e) {
        throw workerException(e);
      }
    }

    @Override
    public void close() throws IOException {
      loader.close();
    }
  }

  private static Exception workerException(InvocationTargetException e) {
    if (e.getCause() instanceof Exception cause) return cause;
    if (e.getCause() instanceof Error cause) throw cause;
    return e;
  }

  public static void main(String[] args) throws Exception {
    int port = 4781;
    Path repoRoot = Paths.get("").toAbsolutePath();
    String sdkModelsOverride = System.getenv("PE_SDK_MODELS_DIR");
    String selfTestModel = null;
    for (int i = 0; i < args.length; i++) {
      if ("--port".equals(args[i]) && i + 1 < args.length) {
        port = Integer.parseInt(args[++i]);
      } else if ("--repo".equals(args[i]) && i + 1 < args.length) {
        repoRoot = Paths.get(args[++i]).toAbsolutePath();
      } else if ("--sdk-models".equals(args[i]) && i + 1 < args.length) {
        sdkModelsOverride = args[++i];
      } else if ("--selftest".equals(args[i]) && i + 1 < args.length) {
        selfTestModel = args[++i];
      }
    }

    TlcStepper stepper = new TlcStepper();
    stepper.scanCatalog(repoRoot, sdkModelsOverride);

    if (selfTestModel != null) {
      try {
        stepper.runSelfTest(selfTestModel);
      } finally {
        if (stepper.session != null) stepper.session.close();
      }
      return;
    }

    if (stepper.byId.containsKey("host-world/HostWorld")) {
      stepper.loadModel("host-world/HostWorld", "HostWorld.cfg", 0);
    } else if (!stepper.catalog.isEmpty()) {
      ModelEntry first = stepper.catalog.get(0);
      stepper.loadModel(first.id, first.cfgs.get(0), 0);
    }

    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
    server.createContext("/api/", stepper::handleApi);
    server.setExecutor(null);
    server.start();
    System.out.println("TLC_STEPPER_READY http://127.0.0.1:" + port);
    System.out.flush();
  }

  private void runSelfTest(String modelId) throws Exception {
    long t0 = System.nanoTime();
    Map<String, Object> snapshot = loadModel(modelId, null, 0);
    long tLoad = System.nanoTime();
    int initTrans = ((List<?>) snapshot.get("transitions")).size();
    long tStepStart = System.nanoTime();
    for (int i = 0; i < 12; i++) {
      if (((List<?>) snapshot.get("transitions")).isEmpty()) break;
      snapshot = session.call("stepByWeights", new Class<?>[] {Map.class, String.class, String.class},
          Collections.emptyMap(), null, null);
    }
    long tStepEnd = System.nanoTime();
    int stepsRun = (int) snapshot.get("stepIndex");
    Map<String, Object> report = new LinkedHashMap<>();
    report.put("modelId", modelId);
    report.put("audience", currentModel.audience);
    report.put("cfg", currentCfg);
    report.put("initCount", snapshot.get("initCount"));
    report.put("loadMs", Math.round(((tLoad - t0) / 1e6) * 10.0) / 10.0);
    report.put("initTransitions", initTrans);
    report.put("truncated", snapshot.get("transitionsTruncated"));
    report.put("stepsRun", stepsRun);
    report.put("avgStepMs", Math.round((((tStepEnd - tStepStart) / 1e6) / Math.max(1, stepsRun)) * 100.0) / 100.0);
    report.put("finalInvariants", snapshot.get("invariants"));
    report.put("catalogCount", catalog.size());
    System.out.println(toJson(report));
  }

  private static Path resolveSdkModelsDir(Path repoRoot, String override) throws IOException {
    if (override != null && !override.isEmpty()) {
      try {
        Path dir = Paths.get(override).toAbsolutePath().normalize();
        if (Files.isDirectory(dir)) return dir;
      } catch (InvalidPathException ignored) {
        // Continue with discovery when the override cannot name a directory.
      }
    }

    String sibling = "../Pe.Revit.Sdk/docs/models";
    Path sdkModelsDir = repoRoot.resolve(sibling).normalize();
    if (Files.isDirectory(sdkModelsDir)) return sdkModelsDir;

    Path gitFile = repoRoot.resolve(".git");
    if (!Files.isRegularFile(gitFile)) return null;
    String pointer = Files.readString(gitFile).strip();
    if (!pointer.startsWith("gitdir:")) return null;
    Path gitDir = repoRoot.resolve(pointer.substring("gitdir:".length()).strip()).normalize();
    Path commonDirFile = gitDir.resolve("commondir");
    if (Files.isRegularFile(commonDirFile)) {
      gitDir = gitDir.resolve(Files.readString(commonDirFile).strip()).normalize();
    }
    for (Path dir = gitDir; dir.getParent() != null; dir = dir.getParent()) {
      if (!dir.getFileName().toString().equals(".git")) continue;
      Path mainSibling = dir.getParent().resolve(sibling).normalize();
      return Files.isDirectory(mainSibling) ? mainSibling : null;
    }
    return null;
  }

  private synchronized void scanCatalog(Path repoRoot, String sdkModelsOverride) throws IOException {
    catalog.clear();
    byId.clear();
    modelDirs.clear();
    modelDirs.put("host-world", repoRoot.resolve("ts/tools/host-world/models"));
    modelDirs.put("kernel-tla", repoRoot.resolve("ts/tools/kernel-tla/models"));
    Path sdkModelsDir = resolveSdkModelsDir(repoRoot, sdkModelsOverride);
    if (sdkModelsDir != null) modelDirs.put("sdk", sdkModelsDir);
    modelDirs.values().removeIf(dir -> !Files.isDirectory(dir));
    for (var root : modelDirs.entrySet()) {
      scanRoot(root.getKey(), root.getValue());
    }
  }

  private void scanRoot(String group, Path dir) throws IOException {
    List<Path> tlas = new ArrayList<>();
    try (var stream = Files.list(dir)) {
      stream
          .filter(p -> p.getFileName().toString().endsWith(".tla"))
          .sorted(Comparator.comparing(p -> p.getFileName().toString()))
          .forEach(tlas::add);
    }
    List<String> allCfgs = new ArrayList<>();
    try (var stream = Files.list(dir)) {
      stream
          .filter(p -> p.getFileName().toString().endsWith(".cfg"))
          .map(p -> p.getFileName().toString())
          .sorted()
          .forEach(allCfgs::add);
    }
    for (Path tla : tlas) {
      String file = tla.getFileName().toString();
      String name = file.substring(0, file.length() - 4);
      if (name.startsWith("Trace") || name.endsWith("Trace") || name.equals("KernelBasis") || name.equals("KernelObligation")) {
        continue;
      }
      List<String> matching = new ArrayList<>();
      for (String cfg : allCfgs) {
        if (cfg.equals(name + ".cfg") || cfg.startsWith(name + "__") || cfg.startsWith(name + "-mut-")) {
          matching.add(cfg);
        }
      }
      if (matching.isEmpty()) continue;
      matching.sort((a, b) -> {
        if (a.equals(name + ".cfg")) return -1;
        if (b.equals(name + ".cfg")) return 1;
        return a.compareTo(b);
      });
      String id = group + "/" + name;
      ModelEntry entry = new ModelEntry(id, group, name, readAudience(tla, name), dir, tla, matching);
      catalog.add(entry);
      byId.put(id, entry);
    }
  }

  private static String readAudience(Path tla, String name) throws IOException {
    try (var reader = Files.newBufferedReader(tla)) {
      for (int i = 0; i < 25; i++) {
        String line = reader.readLine();
        if (line == null) break;
        var tag = AUDIENCE_TAG.matcher(line);
        if (tag.matches()) return tag.group(1);
      }
    }
    return EXHIBIT_MODELS.contains(name) ? "exhibit" : "dev-internal";
  }

  private synchronized Map<String, Object> loadModel(String modelId, String cfgName, int initIndex) throws Exception {
    ModelEntry entry = byId.get(modelId);
    if (entry == null) throw new IllegalArgumentException("Unknown model: " + modelId);
    String chosenCfg = (cfgName != null && !cfgName.isEmpty() && entry.cfgs.contains(cfgName))
        ? cfgName
        : entry.cfgs.get(0);

    String[] entries = System.getProperty("java.class.path").split(Pattern.quote(File.pathSeparator), -1);
    URL[] classpath = new URL[entries.length];
    for (int i = 0; i < entries.length; i++) {
      classpath[i] = Paths.get(entries[i]).toUri().toURL();
    }

    TlcClassLoader loader = new TlcClassLoader(classpath);
    WorkerSession nextSession;
    Map<String, Object> snapshot;
    long mtime;
    try {
      Class<?> workerType = loader.loadClass(TlcClassLoader.WORKER);
      Object worker = workerType
          .getConstructor(String.class, Path.class, Path.class, String.class, int.class, Random.class, List.class)
          .newInstance(modelId, entry.dir, entry.tlaPath, chosenCfg, initIndex, rng, List.copyOf(modelDirs.values()));
      nextSession = new WorkerSession(loader, worker);
      snapshot = nextSession.call("buildSnapshot", new Class<?>[0]);
      mtime = Files.getLastModifiedTime(entry.tlaPath).toMillis();
    } catch (Exception | Error e) {
      try {
        loader.close();
      } catch (IOException closeError) {
        e.addSuppressed(closeError);
      }
      if (e instanceof InvocationTargetException invocationError) throw workerException(invocationError);
      throw e;
    }

    WorkerSession previous = session;
    session = nextSession;
    currentModel = entry;
    currentCfg = chosenCfg;
    currentInitIndex = (int) snapshot.get("initIndex");
    loadedMtime = mtime;
    if (previous != null) previous.close();
    return modelSnapshot(snapshot);
  }

  private Map<String, Object> modelSnapshot(Map<String, Object> snapshot) {
    snapshot.put("modelId", currentModel.id);
    snapshot.put("modelName", currentModel.name);
    snapshot.put("group", currentModel.group);
    snapshot.put("audience", currentModel.audience);
    snapshot.put("cfg", currentCfg);
    snapshot.put("cfgs", currentModel.cfgs);
    snapshot.put("sourcePath", currentModel.tlaPath.toAbsolutePath().toString());
    try {
      snapshot.put("fileChangedOnDisk", Files.getLastModifiedTime(currentModel.tlaPath).toMillis() != loadedMtime);
    } catch (IOException ignored) {
      snapshot.put("fileChangedOnDisk", false);
    }
    return snapshot;
  }

  @SuppressWarnings("unchecked")
  private void handleApi(HttpExchange ex) throws IOException {
    ex.getResponseHeaders().add("Access-Control-Allow-Origin", "*");
    ex.getResponseHeaders().add("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    ex.getResponseHeaders().add("Access-Control-Allow-Headers", "Content-Type");
    if ("OPTIONS".equalsIgnoreCase(ex.getRequestMethod())) {
      ex.sendResponseHeaders(204, -1);
      return;
    }

    String path = ex.getRequestURI().getPath();
    String bodyStr = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8).trim();
    Map<String, Object> body = bodyStr.isEmpty()
        ? Collections.emptyMap()
        : (Map<String, Object>) JsonParser.parse(bodyStr);

    try {
      Object response;
      if ("/api/models".equals(path)) {
        List<Map<String, Object>> list = new ArrayList<>();
        for (ModelEntry m : catalog) {
          Map<String, Object> row = new LinkedHashMap<>();
          row.put("id", m.id);
          row.put("group", m.group);
          row.put("name", m.name);
          row.put("audience", m.audience);
          row.put("cfgs", m.cfgs);
          row.put("sourcePath", m.tlaPath.toAbsolutePath().toString());
          list.add(row);
        }
        response = Map.of("models", list);
      } else if ("/api/state".equals(path)) {
        response = modelSnapshot(session.call("buildSnapshot", new Class<?>[0]));
      } else if ("/api/load".equals(path)) {
        String mid = asString(body.get("modelId"), currentModel.id);
        String cfg = asString(body.get("cfg"), null);
        int initIdx = asInt(body.get("initIndex"), 0);
        response = loadModel(mid, cfg, initIdx);
      } else if ("/api/reload".equals(path)) {
        response = loadModel(currentModel.id, currentCfg, currentInitIndex);
      } else if ("/api/step".equals(path)) {
        if (body.containsKey("transitionId")) {
          response = modelSnapshot(session.call("stepByTransitionId", new Class<?>[] {int.class},
              asInt(body.get("transitionId"), 0)));
        } else {
          Map<String, Double> weights = new LinkedHashMap<>();
          if (body.get("weights") instanceof Map<?, ?> wm) {
            for (Map.Entry<?, ?> e : wm.entrySet()) {
              if (e.getValue() instanceof Number n) weights.put(String.valueOf(e.getKey()), n.doubleValue());
            }
          }
          String action = asString(body.get("action"), null);
          String target = asString(body.get("target"), null);
          response = modelSnapshot(session.call("stepByWeights", new Class<?>[] {Map.class, String.class, String.class},
              weights, action, target));
        }
      } else if ("/api/back".equals(path)) {
        response = modelSnapshot(session.call("back", new Class<?>[0]));
      } else if ("/api/jump".equals(path)) {
        response = modelSnapshot(session.call("jumpTo", new Class<?>[] {int.class}, asInt(body.get("index"), 0)));
      } else if ("/api/reset".equals(path)) {
        response = modelSnapshot(session.call("jumpTo", new Class<?>[] {int.class}, 0));
      } else if ("/api/find-bug".equals(path)) {
        List<Set<String>> skipPasses = new ArrayList<>();
        if (body.get("skipPasses") instanceof List<?> rawPasses) {
          for (Object p : rawPasses) skipPasses.add(toStringSet(p));
        }
        if (skipPasses.isEmpty()) {
          skipPasses.add(toStringSet(body.get("skipActions")));
        }
        Set<String> ignore = toStringSet(body.get("ignoreVars"));
        int maxStates = asInt(body.get("maxStates"), 6000);
        int maxDepth = asInt(body.get("maxDepth"), 7);
        response = session.call("findShortestViolation", new Class<?>[] {List.class, Set.class, int.class, int.class},
            skipPasses, ignore, maxStates, maxDepth);
      } else if ("/api/source".equals(path)) {
        handleSource(ex);
        return;
      } else {
        sendJson(ex, 404, Map.of("error", "Not found: " + path));
        return;
      }
      sendJson(ex, 200, response);
    } catch (Exception e) {
      e.printStackTrace(System.err);
      sendJson(ex, 500, Map.of("error", e.getClass().getSimpleName() + ": " + e.getMessage()));
    }
  }

  private void handleSource(HttpExchange ex) throws IOException {
    String query = ex.getRequestURI().getRawQuery();
    String modelId = queryParam(query, "modelId");
    String module = queryParam(query, "module");
    if (modelId == null && module == null && currentModel != null) {
      sendJson(ex, 200, sourcePayload(currentModel.id, currentModel.tlaPath));
      return;
    }

    String group = null;
    if (modelId != null) {
      String[] parts = modelId.split("/", 2);
      if (parts.length != 2 || module != null) {
        sendJson(ex, 400, Map.of("error", "Use either modelId=<group>/<module> or module=<name>"));
        return;
      }
      group = parts[0];
      module = parts[1];
    }
    if (module != null && !MODULE_NAME.matcher(module).matches()) {
      sendJson(ex, 400, Map.of("error", "Invalid module name"));
      return;
    }
    if (module != null) {
      for (var root : modelDirs.entrySet()) {
        if (group != null && !group.equals(root.getKey())) continue;
        Path tlaPath = root.getValue().resolve(module + ".tla");
        if (Files.isRegularFile(tlaPath, LinkOption.NOFOLLOW_LINKS)) {
          sendJson(ex, 200, sourcePayload(root.getKey() + "/" + module, tlaPath));
          return;
        }
      }
    }
    sendJson(ex, 404, Map.of("error", "Model source not found"));
  }

  private static String queryParam(String query, String name) {
    if (query == null) return null;
    for (String param : query.split("&")) {
      String[] pair = param.split("=", 2);
      if (URLDecoder.decode(pair[0], StandardCharsets.UTF_8).equals(name)) {
        return pair.length == 2 ? URLDecoder.decode(pair[1], StandardCharsets.UTF_8) : "";
      }
    }
    return null;
  }

  private static Map<String, String> sourcePayload(String modelId, Path tlaPath) throws IOException {
    return Map.of(
        "modelId", modelId,
        "sourcePath", tlaPath.toAbsolutePath().toString(),
        "source", Files.readString(tlaPath, StandardCharsets.UTF_8));
  }

  private static String asString(Object o, String fallback) {
    return o instanceof String s && !s.isEmpty() ? s : fallback;
  }

  private static int asInt(Object o, int fallback) {
    if (o instanceof Number n) return n.intValue();
    if (o instanceof String s) return Integer.parseInt(s);
    return fallback;
  }

  private static Set<String> toStringSet(Object o) {
    Set<String> out = new HashSet<>();
    if (o instanceof List<?> list) {
      for (Object item : list) out.add(String.valueOf(item));
    }
    return out;
  }

  private void sendJson(HttpExchange ex, int status, Object payload) throws IOException {
    byte[] bytes = toJson(payload).getBytes(StandardCharsets.UTF_8);
    ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
    ex.sendResponseHeaders(status, bytes.length);
    try (OutputStream os = ex.getResponseBody()) {
      os.write(bytes);
    }
  }

  public static final class TlcWorker {
    private static final int TRANSITION_CAP_PER_ACTION = 64;

    private final Random rng;
    private final FastTool tool;
    private final int currentInitIndex;
    private final int currentInitCount;
    private final List<HistoryFrame> history = new ArrayList<>();
    private int cursor = 0;
    private List<Transition> currentTransitions;
    private boolean transitionsTruncated;

    public TlcWorker(
        String modelId, Path dir, Path tlaPath, String chosenCfg, int initIndex, Random rng, List<Path> libraryDirs) {
      long t0 = System.nanoTime();
      this.rng = rng;
      String dirStr = dir.toAbsolutePath().toString();
      List<String> searchPaths = new ArrayList<>();
      searchPaths.add(dirStr);
      for (Path libraryDir : libraryDirs) {
        if (!libraryDir.equals(dir)) searchPaths.add(libraryDir.toAbsolutePath().toString());
      }
      SimpleFilenameToStream resolver = new SimpleFilenameToStream(searchPaths.toArray(String[]::new));
      String specBase = tlaPath.toAbsolutePath().toString();
      String cfgBase = dir.resolve(chosenCfg).toAbsolutePath().toString();
      if (specBase.endsWith(".tla")) specBase = specBase.substring(0, specBase.length() - 4);
      if (cfgBase.endsWith(".cfg")) cfgBase = cfgBase.substring(0, cfgBase.length() - 4);

      tool = new FastTool(dirStr, specBase, cfgBase, resolver);
      StateVec inits = tool.getInitStates();
      if (inits.size() == 0) {
        throw new IllegalStateException("Init produced zero states for " + modelId + " / " + chosenCfg);
      }

      currentInitCount = inits.size();
      currentInitIndex = Math.max(0, Math.min(currentInitCount - 1, initIndex));
      TLCState initState = inits.elementAt(currentInitIndex);
      double ms = (System.nanoTime() - t0) / 1e6;
      HistoryFrame frame = buildFrame(0, "Init", null, initState, ms);
      history.add(frame);
      currentTransitions = computeTransitions(initState, frame.stateJson);
    }

    private static final class Transition {
      final int id;
      final String actionName;
      final TLCState nextState;
      final Map<String, Object> nextJson;
      final List<String> changedVars;
      final List<Map<String, Object>> brokenInvariants;
      final List<Map<String, Object>> brokenActions;

      Transition(
          int id,
          String actionName,
          TLCState nextState,
          Map<String, Object> nextJson,
          List<String> changedVars,
          List<Map<String, Object>> brokenInvariants,
          List<Map<String, Object>> brokenActions) {
        this.id = id;
        this.actionName = actionName;
        this.nextState = nextState;
        this.nextJson = nextJson;
        this.changedVars = changedVars;
        this.brokenInvariants = brokenInvariants;
        this.brokenActions = brokenActions;
      }
    }

    private static final class HistoryFrame {
      final int stepIndex;
      final String actionName;
      final TLCState state;
      final Map<String, Object> stateJson;
      final List<Map<String, Object>> invariants;
      final List<Map<String, Object>> impliedActions;
      final double tlcMs;

      HistoryFrame(
          int stepIndex,
          String actionName,
          TLCState state,
          Map<String, Object> stateJson,
          List<Map<String, Object>> invariants,
          List<Map<String, Object>> impliedActions,
          double tlcMs) {
        this.stepIndex = stepIndex;
        this.actionName = actionName;
        this.state = state;
        this.stateJson = stateJson;
        this.invariants = invariants;
        this.impliedActions = impliedActions;
        this.tlcMs = tlcMs;
      }
    }

    private HistoryFrame buildFrame(int idx, String actionName, TLCState prev, TLCState state, double tlcMs) {
      Map<String, Object> stateJson = stateToMap(state);
      List<Map<String, Object>> invList = checkInvariants(state);
      List<Map<String, Object>> actList = prev == null ? Collections.emptyList() : checkImpliedActions(prev, state);
      return new HistoryFrame(idx, actionName, state, stateJson, invList, actList, Math.round(tlcMs * 100.0) / 100.0);
    }

    private List<Map<String, Object>> checkInvariants(TLCState state) {
      List<Map<String, Object>> out = new ArrayList<>();
      Action[] invs = tool.getInvariants();
      String[] names = tool.getSpecProcessor().getInvariantsNames();
      for (int i = 0; i < invs.length; i++) {
        boolean ok = false;
        String err = null;
        try {
          ok = tool.isValid(invs[i], state);
        } catch (Exception e) {
          ok = false;
          err = e.getMessage() != null ? e.getMessage() : e.toString();
        }
        Map<String, Object> item = new LinkedHashMap<>();
        item.put("name", i < names.length ? names[i] : invs[i].getName().toString());
        item.put("ok", ok);
        if (err != null) item.put("error", err);
        out.add(item);
      }
      return out;
    }

    private List<Map<String, Object>> checkImpliedActions(TLCState prev, TLCState next) {
      List<Map<String, Object>> out = new ArrayList<>();
      Action[] acts = tool.getImpliedActions();
      String[] names = tool.getSpecProcessor().getImpliedActionNames();
      for (int i = 0; i < acts.length; i++) {
        boolean ok = false;
        String err = null;
        try {
          ok = tool.isValid(acts[i], prev, next);
        } catch (Exception e) {
          err = e.getMessage() != null ? e.getMessage() : e.toString();
        }
        Map<String, Object> item = new LinkedHashMap<>();
        item.put("name", i < names.length ? names[i] : acts[i].getName().toString());
        item.put("ok", ok);
        if (err != null) item.put("error", err);
        out.add(item);
      }
      return out;
    }

    private List<Transition> computeTransitions(TLCState cur, Map<String, Object> curJson) {
      List<Transition> out = new ArrayList<>();
      Action[] actions = tool.getActions();
      this.transitionsTruncated = false;
      int tid = 0;
      for (Action act : actions) {
        String rawName = actionName(act);
        StateVec nexts;
        try {
          nexts = tool.getNextStates(act, cur);
        } catch (Exception e) {
          System.err.println("getNextStates failed on " + rawName + ": " + e);
          continue;
        }
        if (nexts.size() > TRANSITION_CAP_PER_ACTION) {
          this.transitionsTruncated = true;
        }
        int cap = Math.min(nexts.size(), TRANSITION_CAP_PER_ACTION);
        for (int i = 0; i < cap; i++) {
          TLCState ns = nexts.elementAt(i);
          Map<String, Object> nJson = stateToMap(ns);
          if (nJson.equals(curJson) && actions.length > 1) {
            continue;
          }
          String resolvedName = resolveActionName(rawName, nJson);
          List<String> changed = diffKeys(curJson, nJson);
          List<Map<String, Object>> brokenInv = new ArrayList<>();
          for (Map<String, Object> inv : checkInvariants(ns)) {
            if (!Boolean.TRUE.equals(inv.get("ok"))) brokenInv.add(inv);
          }
          List<Map<String, Object>> brokenAct = new ArrayList<>();
          for (Map<String, Object> ia : checkImpliedActions(cur, ns)) {
            if (!Boolean.TRUE.equals(ia.get("ok"))) brokenAct.add(ia);
          }
          out.add(new Transition(tid++, resolvedName, ns, nJson, changed, brokenInv, brokenAct));
        }
      }
      return out;
    }

    private String resolveActionName(String rawName, Map<String, Object> nextJson) {
      Object le = nextJson.get("lastEvent");
      if (le instanceof Map<?, ?> map) {
        Object a = map.get("action");
        if (a instanceof String s && !s.isEmpty() && !"Init".equals(s)) {
          return s;
        }
      }
      return rawName;
    }

    private List<String> diffKeys(Map<String, Object> a, Map<String, Object> b) {
      List<String> diff = new ArrayList<>();
      for (String k : b.keySet()) {
        Object va = a.get(k);
        Object vb = b.get(k);
        if (va == null ? vb != null : !va.equals(vb)) {
          diff.add(k);
        }
      }
      return diff;
    }

    public Map<String, Object> stepByTransitionId(int id) {
      for (Transition t : currentTransitions) {
        if (t.id == id) return applyTransition(t);
      }
      throw new IllegalArgumentException("No transition id " + id);
    }

    public Map<String, Object> stepByWeights(
        Map<String, Double> weights, String filterAction, String filterTarget) {
      if (currentTransitions.isEmpty()) return buildSnapshot();
      List<Transition> pool = new ArrayList<>();
      for (Transition t : currentTransitions) {
        if (filterAction != null && !filterAction.isEmpty() && !t.actionName.equals(filterAction)) {
          continue;
        }
        if (filterTarget != null && !filterTarget.isEmpty()) {
          Object le = t.nextJson.get("lastEvent");
          if (le instanceof Map<?, ?> m) {
            if (!filterTarget.equals(m.get("revit")) && !filterTarget.equals(m.get("doc"))) continue;
          }
        }
        pool.add(t);
      }
      if (pool.isEmpty()) return buildSnapshot();

      double[] wArr = new double[pool.size()];
      double total = 0;
      for (int i = 0; i < pool.size(); i++) {
        double w = weights.getOrDefault(pool.get(i).actionName, 1.0);
        wArr[i] = Math.max(0.001, w);
        total += wArr[i];
      }
      double r = rng.nextDouble() * total;
      double acc = 0;
      for (int i = 0; i < pool.size(); i++) {
        acc += wArr[i];
        if (r <= acc) return applyTransition(pool.get(i));
      }
      return applyTransition(pool.get(pool.size() - 1));
    }

    private Map<String, Object> applyTransition(Transition chosen) {
      long t0 = System.nanoTime();
      while (history.size() > cursor + 1) {
        history.remove(history.size() - 1);
      }
      HistoryFrame prev = history.get(cursor);
      List<Transition> nextList = computeTransitions(chosen.nextState, chosen.nextJson);
      double ms = (System.nanoTime() - t0) / 1e6;
      HistoryFrame nextFrame = buildFrame(history.size(), chosen.actionName, prev.state, chosen.nextState, ms);
      history.add(nextFrame);
      cursor = history.size() - 1;
      currentTransitions = nextList;
      return buildSnapshot();
    }

    public Map<String, Object> back() {
      return jumpTo(cursor - 1);
    }

    public Map<String, Object> jumpTo(int index) {
      int clamped = Math.max(0, Math.min(history.size() - 1, index));
      cursor = clamped;
      HistoryFrame f = history.get(cursor);
      currentTransitions = computeTransitions(f.state, f.stateJson);
      return buildSnapshot();
    }

    private static final class BfsNode {
      final TLCState state;
      final Map<String, Object> json;
      final BfsNode parent;
      final String actionName;
      final int depth;

      BfsNode(TLCState state, Map<String, Object> json, BfsNode parent, String actionName, int depth) {
        this.state = state;
        this.json = json;
        this.parent = parent;
        this.actionName = actionName;
        this.depth = depth;
      }
    }

    private static String canonicalStateKey(Map<String, Object> json, Set<String> ignoreVars) {
      Map<String, Object> copy = new TreeMap<>();
      for (Map.Entry<String, Object> e : json.entrySet()) {
        if (!ignoreVars.contains(e.getKey())) copy.put(e.getKey(), e.getValue());
      }
      return toJson(copy);
    }

    public Map<String, Object> findShortestViolation(
        List<Set<String>> skipPasses, Set<String> ignoreVars, int maxStates, int maxDepth) {
      long t0 = System.nanoTime();
      HistoryFrame rootFrame = history.get(cursor);
      Action[] actions = tool.getActions();

      BfsOutcome outcome = new BfsOutcome(null, null, 0);
      int totalExplored = 0;
      boolean ranUnfiltered = false;
      for (Set<String> skip : skipPasses) {
        if (skip.isEmpty()) ranUnfiltered = true;
        outcome = runBfs(rootFrame, actions, skip, ignoreVars, maxStates, maxDepth);
        totalExplored += outcome.explored;
        if (outcome.winner != null) break;
      }
      if (outcome.winner == null && !ranUnfiltered) {
        outcome = runBfs(rootFrame, actions, Collections.emptySet(), ignoreVars, Math.max(1000, maxStates / 2), maxDepth);
        totalExplored += outcome.explored;
      }

      double ms = Math.round(((System.nanoTime() - t0) / 1e6) * 10.0) / 10.0;
      Map<String, Object> res = new LinkedHashMap<>();
      res.put("explored", totalExplored);
      res.put("ms", ms);
      if (outcome.winner == null) {
        res.put("found", false);
        return res;
      }
      List<BfsNode> path = new ArrayList<>();
      for (BfsNode n = outcome.winner; n.parent != null; n = n.parent) path.add(n);
      Collections.reverse(path);

      while (history.size() > cursor + 1) history.remove(history.size() - 1);
      int startIdx = cursor;
      List<String> stepNames = new ArrayList<>();
      TLCState prev = rootFrame.state;
      for (BfsNode node : path) {
        stepNames.add(node.actionName);
        history.add(buildFrame(history.size(), node.actionName, prev, node.state, 0.0));
        prev = node.state;
      }
      res.put("found", true);
      res.put("brokenInvariant", outcome.brokenName);
      res.put("startIndex", startIdx);
      res.put("endIndex", history.size() - 1);
      res.put("steps", stepNames);
      return res;
    }

    private static final class BfsOutcome {
      final BfsNode winner;
      final String brokenName;
      final int explored;

      BfsOutcome(BfsNode winner, String brokenName, int explored) {
        this.winner = winner;
        this.brokenName = brokenName;
        this.explored = explored;
      }
    }

    private BfsOutcome runBfs(
        HistoryFrame rootFrame,
        Action[] actions,
        Set<String> skipActions,
        Set<String> ignoreVars,
        int maxStates,
        int maxDepth) {
      ArrayDeque<BfsNode> q = new ArrayDeque<>();
      HashSet<String> seen = new HashSet<>();
      BfsNode root = new BfsNode(rootFrame.state, rootFrame.stateJson, null, null, 0);
      q.add(root);
      seen.add(canonicalStateKey(rootFrame.stateJson, ignoreVars));

      int explored = 0;
      BfsNode winner = null;
      String brokenName = null;

      while (!q.isEmpty() && explored < maxStates && winner == null) {
        BfsNode cur = q.poll();
        if (cur.depth >= maxDepth) continue;
        for (Action act : actions) {
          String rawName = actionName(act);
          if (skipActions.contains(rawName)) continue;
          StateVec nexts;
          try {
            nexts = tool.getNextStates(act, cur.state);
          } catch (Exception e) {
            continue;
          }
          int cap = Math.min(nexts.size(), 16);
          for (int i = 0; i < cap; i++) {
            TLCState ns = nexts.elementAt(i);
            Map<String, Object> nJson = stateToMap(ns);
            String sig = canonicalStateKey(nJson, ignoreVars);
            if (!seen.add(sig)) continue;
            explored++;
            String aName = resolveActionName(rawName, nJson);
            BfsNode child = new BfsNode(ns, nJson, cur, aName, cur.depth + 1);
            for (Map<String, Object> inv : checkInvariants(ns)) {
              if (!Boolean.TRUE.equals(inv.get("ok")) && inv.get("error") == null) {
                winner = child;
                brokenName = String.valueOf(inv.get("name"));
                break;
              }
            }
            if (winner != null) break;
            for (Map<String, Object> ia : checkImpliedActions(cur.state, ns)) {
              if (!Boolean.TRUE.equals(ia.get("ok")) && ia.get("error") == null) {
                winner = child;
                brokenName = String.valueOf(ia.get("name"));
                break;
              }
            }
            if (winner != null) break;
            if (explored < maxStates) q.add(child);
          }
          if (winner != null) break;
        }
      }
      return new BfsOutcome(winner, brokenName, explored);
    }

    private static String actionName(Action action) {
      return action.getName() != null ? action.getName().toString() : action.toString();
    }

    public Map<String, Object> buildSnapshot() {
      HistoryFrame f = history.get(cursor);
      Map<String, Object> out = new LinkedHashMap<>();
      out.put("engine", "live-tlc");
      out.put("declaredActions", Arrays.stream(tool.getActions())
          .map(TlcWorker::actionName)
          .distinct()
          .toList());
      out.put("initIndex", currentInitIndex);
      out.put("initCount", currentInitCount);
      out.put("stepIndex", cursor);
      out.put("historyLength", history.size());
      out.put("actionName", f.actionName);
      out.put("tlcMs", f.tlcMs);
      out.put("transitionsTruncated", transitionsTruncated);
      out.put("state", f.stateJson);
      var module = tool.getSpecProcessor().getRootModule();
      switch (module.getName().toString()) {
        case "ShellReadings" -> {
          for (var constant : module.getConstantDecls()) {
            if (constant.getName().toString().equals("Cap")) {
              out.put("shellQueueCapacity", valueToJava((IValue) tool.lookup(constant, Context.Empty, false)));
            }
          }
        }
        case "DocumentIdentity" -> out.put("openTokenKeys",
            valueToJava(tool.eval(module.getOpDef("OpenTokenKeys").getBody(), Context.Empty, f.state)));
        case "WorkCommit" -> out.put("workBarrier",
            valueToJava(tool.eval(module.getOpDef("Barrier").getBody(), Context.Empty, f.state)));
        case "WorkLineage" -> {
          var pair = module.getOpDef("Pair");
          Map<String, Object> pairs = new LinkedHashMap<>();
          if (f.stateJson.get("status") instanceof Map<?, ?> statuses) {
            for (var key : statuses.keySet()) {
              String event = key.toString();
              var context = Context.Empty.cons(pair.getParams()[0], new StringValue(event));
              pairs.put(event, valueToJava(tool.eval(pair.getBody(), context, f.state)));
            }
          }
          out.put("lineagePairs", pairs);
        }
      }
      out.put("invariants", f.invariants);
      out.put("impliedActions", f.impliedActions);

      List<Map<String, Object>> transOut = new ArrayList<>();
      for (Transition t : currentTransitions) {
        Map<String, Object> row = new LinkedHashMap<>();
        row.put("id", t.id);
        row.put("action", t.actionName);
        row.put("changedVars", t.changedVars);
        row.put("wouldBreak", !t.brokenInvariants.isEmpty() || !t.brokenActions.isEmpty());
        Object le = t.nextJson.get("lastEvent");
        if (le instanceof Map<?, ?> m) {
          row.put("actor", m.get("actor"));
          row.put("revit", m.get("revit"));
          row.put("doc", m.get("doc"));
          row.put("detail", m.get("detail"));
        }
        transOut.add(row);
      }
      out.put("transitions", transOut);
      return out;
    }

    private Map<String, Object> stateToMap(TLCState st) {
      Map<String, Object> out = new TreeMap<>();
      for (Map.Entry<UniqueString, IValue> e : st.getVals().entrySet()) {
        out.put(e.getKey().toString(), valueToJava(e.getValue()));
      }
      // An empty finite function can also be a sequence. HostWorld's queue values are sequences.
      if (out.get("revitQueue") instanceof Map<?, ?> queues) {
        Map<Object, Object> normalized = new LinkedHashMap<>();
        queues.forEach((revit, queue) ->
            normalized.put(revit, queue instanceof Map<?, ?> map && map.isEmpty() ? List.of() : queue));
        out.put("revitQueue", normalized);
      }
      return out;
    }

    private Object valueToJava(IValue val) {
      if (val == null) return null;
      if (val instanceof IntValue iv) return iv.val;
      if (val instanceof BoolValue bv) return bv.getVal();
      if (val instanceof StringValue sv) return sv.getVal().toString();
      if (val instanceof ModelValue mv) return mv.val.toString();
      if (val instanceof TupleValue tv) {
        List<Object> arr = new ArrayList<>(tv.elems.length);
        for (Value el : tv.elems) arr.add(valueToJava(el));
        return arr;
      }
      if (val instanceof RecordValue rv) {
        Map<String, Object> obj = new LinkedHashMap<>();
        for (int i = 0; i < rv.names.length; i++) obj.put(rv.names[i].toString(), valueToJava(rv.values[i]));
        return obj;
      }
      if (val instanceof FcnLambdaValue flv) {
        Value rcd = flv.toFcnRcd();
        if (rcd != null && rcd != val) return valueToJava(rcd);
      }
      if (val instanceof FcnRcdValue fv) {
        if ((fv.values.length != 0 || fv.domain == null) && fv.toTuple() instanceof TupleValue tuple) {
          return valueToJava(tuple);
        }
        Map<String, Object> obj = new LinkedHashMap<>();
        for (int i = 0; i < fv.values.length; i++) {
          String key = fv.domain == null
              ? Integer.toString(fv.intv.low + i) : String.valueOf(valueToJava(fv.domain[i]));
          obj.put(key, valueToJava(fv.values[i]));
        }
        return obj;
      }
      if (val instanceof SetEnumValue sev) {
        List<Object> arr = new ArrayList<>(sev.elems.size());
        for (int i = 0; i < sev.elems.size(); i++) arr.add(valueToJava(sev.elems.elementAt(i)));
        return arr;
      }
      if (val instanceof IntervalValue iv) {
        List<Object> arr = new ArrayList<>();
        for (int i = iv.low; i <= iv.high; i++) arr.add(i);
        return arr;
      }
      if (val instanceof Enumerable en) {
        List<Object> arr = new ArrayList<>();
        ValueEnumeration elems = en.elements();
        Value elem;
        while ((elem = elems.nextElement()) != null) arr.add(valueToJava(elem));
        return arr;
      }
      return val.toString();
    }
  }

  /** Proper recursive-descent JSON parser (no regexes, zero external deps). */
  private static final class JsonParser {
    private final String s;
    private int pos = 0;

    private JsonParser(String s) {
      this.s = s;
    }

    static Object parse(String s) {
      JsonParser p = new JsonParser(s);
      p.skipWs();
      return p.readValue();
    }

    private void skipWs() {
      while (pos < s.length() && Character.isWhitespace(s.charAt(pos))) pos++;
    }

    private Object readValue() {
      skipWs();
      if (pos >= s.length()) throw new IllegalArgumentException("Unexpected end of JSON");
      char c = s.charAt(pos);
      if (c == '{') return readObject();
      if (c == '[') return readArray();
      if (c == '"') return readString();
      if (c == 't') { pos += 4; return Boolean.TRUE; }
      if (c == 'f') { pos += 5; return Boolean.FALSE; }
      if (c == 'n') { pos += 4; return null; }
      return readNumber();
    }

    private Map<String, Object> readObject() {
      pos++; // '{'
      Map<String, Object> m = new LinkedHashMap<>();
      skipWs();
      if (pos < s.length() && s.charAt(pos) == '}') { pos++; return m; }
      while (pos < s.length()) {
        skipWs();
        String key = readString();
        skipWs();
        if (s.charAt(pos++) != ':') throw new IllegalArgumentException("Expected ':' at " + pos);
        Object val = readValue();
        m.put(key, val);
        skipWs();
        char next = s.charAt(pos++);
        if (next == '}') break;
        if (next != ',') throw new IllegalArgumentException("Expected ',' or '}' at " + pos);
      }
      return m;
    }

    private List<Object> readArray() {
      pos++; // '['
      List<Object> list = new ArrayList<>();
      skipWs();
      if (pos < s.length() && s.charAt(pos) == ']') { pos++; return list; }
      while (pos < s.length()) {
        list.add(readValue());
        skipWs();
        char next = s.charAt(pos++);
        if (next == ']') break;
        if (next != ',') throw new IllegalArgumentException("Expected ',' or ']' at " + pos);
      }
      return list;
    }

    private String readString() {
      pos++; // '"'
      StringBuilder sb = new StringBuilder();
      while (pos < s.length()) {
        char c = s.charAt(pos++);
        if (c == '"') return sb.toString();
        if (c == '\\') {
          char esc = s.charAt(pos++);
          switch (esc) {
            case '"', '\\', '/' -> sb.append(esc);
            case 'n' -> sb.append('\n');
            case 'r' -> sb.append('\r');
            case 't' -> sb.append('\t');
            case 'u' -> {
              sb.append((char) Integer.parseInt(s.substring(pos, pos + 4), 16));
              pos += 4;
            }
            default -> sb.append(esc);
          }
        } else {
          sb.append(c);
        }
      }
      throw new IllegalArgumentException("Unterminated string");
    }

    private Number readNumber() {
      int start = pos;
      if (s.charAt(pos) == '-') pos++;
      while (pos < s.length() && Character.isDigit(s.charAt(pos))) pos++;
      boolean isFloat = false;
      if (pos < s.length() && s.charAt(pos) == '.') {
        isFloat = true;
        pos++;
        while (pos < s.length() && Character.isDigit(s.charAt(pos))) pos++;
      }
      if (pos < s.length() && (s.charAt(pos) == 'e' || s.charAt(pos) == 'E')) {
        isFloat = true;
        pos++;
        if (pos < s.length() && (s.charAt(pos) == '+' || s.charAt(pos) == '-')) pos++;
        while (pos < s.length() && Character.isDigit(s.charAt(pos))) pos++;
      }
      String num = s.substring(start, pos);
      return isFloat ? Double.parseDouble(num) : Long.parseLong(num);
    }
  }

  // Called by the isolated worker to canonicalize state keys.
  public static String toJson(Object obj) {
    if (obj == null) return "null";
    if (obj instanceof Boolean || obj instanceof Number) return obj.toString();
    if (obj instanceof String s) return quote(s);
    if (obj instanceof List<?> list) {
      StringBuilder sb = new StringBuilder("[");
      for (int i = 0; i < list.size(); i++) {
        if (i > 0) sb.append(',');
        sb.append(toJson(list.get(i)));
      }
      return sb.append(']').toString();
    }
    if (obj instanceof Map<?, ?> map) {
      StringBuilder sb = new StringBuilder("{");
      boolean first = true;
      for (Map.Entry<?, ?> e : map.entrySet()) {
        if (!first) sb.append(',');
        first = false;
        sb.append(quote(String.valueOf(e.getKey()))).append(':').append(toJson(e.getValue()));
      }
      return sb.append('}').toString();
    }
    return quote(obj.toString());
  }

  private static String quote(String s) {
    StringBuilder sb = new StringBuilder("\"");
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      switch (c) {
        case '"' -> sb.append("\\\"");
        case '\\' -> sb.append("\\\\");
        case '\n' -> sb.append("\\n");
        case '\r' -> sb.append("\\r");
        case '\t' -> sb.append("\\t");
        default -> {
          if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
          else sb.append(c);
        }
      }
    }
    return sb.append('"').toString();
  }
}
