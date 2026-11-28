import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeSet;

import tla2sany.drivers.SANY;
import tla2sany.modanalyzer.SpecObj;
import tla2sany.semantic.ModuleNode;
import tlc2.tool.impl.ModelConfig;
import tlc2.util.Vect;
import tlc2.value.impl.BoolValue;
import tlc2.value.impl.ModelValue;
import tlc2.value.impl.StringValue;
import util.SimpleFilenameToStream;
import util.ToolIO;

final class MutantLint {
    private record Baseline(ModuleNode module, ModelConfig config, Map<String, Object> constants) {}

    public static void main(String[] args) throws Exception {
        var resolver = new SimpleFilenameToStream();
        var baselines = new HashMap<String, Baseline>();
        for (int i = 0; i < args.length; i += 2) {
            String cfg = args[i];
            String target = args[i + 1];
            String model = cfg.split("(__|-mut-)", 2)[0];
            var baseline = baselines.get(model);
            if (baseline == null) {
                var spec = new SpecObj(model + ".tla", resolver);
                var diagnostics = new ByteArrayOutputStream();
                try (var output = new PrintStream(diagnostics, false, StandardCharsets.UTF_8)) {
                    ToolIO.out = output;
                    SANY.frontEndMain(spec, model + ".tla", output);
                } finally {
                    ToolIO.out = System.out;
                }
                if (spec.getErrorLevel() != 0 || spec.getRootModule() == null) {
                    throw new IllegalArgumentException("Cannot lint " + model + ": " + diagnostics);
                }
                var config = readConfig(model + ".cfg", resolver);
                baseline = new Baseline(spec.getRootModule(), config, constants(config));
                baselines.put(model, baseline);
            }
            var mutant = readConfig(cfg, resolver);
            lint(cfg, target, baseline, mutant);
        }
    }

    private static ModelConfig readConfig(String file, SimpleFilenameToStream resolver) {
        var config = new ModelConfig(file, resolver);
        config.parse();
        return config;
    }

    private static Map<String, Object> constants(ModelConfig config) {
        var values = new HashMap<String, Object>();
        Vect<?> assignments = config.getConstants();
        for (var assignment : Collections.list(assignments.elements())) {
            var parts = (Vect<?>) assignment;
            values.put(parts.firstElement().toString(), parts.lastElement());
        }
        values.putAll(config.getOverrides());
        return values;
    }

    private static void lint(String cfg, String target, Baseline baseline, ModelConfig mutant) {
        var base = baseline.config();
        var defaultChecks = assertions(base);
        if (!defaultChecks.remove(target)) {
            emit(cfg, "TARGET_UNCHECKED_ON_DEFAULT", target + " is absent from the default checks");
        }
        if (!defaultChecks.isEmpty() && Collections.disjoint(defaultChecks, assertions(mutant))) {
            emit(cfg, "TARGET_ONLY", "isolates " + target + " and drops all other default checks");
        }
        if (!Objects.equals(base.getOverrides().get(target), mutant.getOverrides().get(target))) {
            emit(cfg, "TARGET_REBOUND", "the mutant changes the configuration binding of " + target);
        }

        var definition = baseline.module().getOpDef(target);
        if (definition == null) return; // TLC diagnoses an unknown target.
        if (definition.getLevel() == 0) {
            emit(cfg, "CONSTANT_TARGET", target + " checks a constant expression");
        }
        var switches = new TreeSet<String>();
        for (var name : changedSwitches(baseline.constants(), constants(mutant))) {
            if (definition.getAllParams().stream().anyMatch(param -> param.getName().toString().equals(name))) {
                switches.add(name);
            }
        }
        if (!switches.isEmpty()) {
            emit(cfg, "TARGET_READS_SWITCH", target + " depends on " + String.join(", ", switches));
        }
    }

    private static Set<String> assertions(ModelConfig config) {
        Vect<?> invariants = config.getInvariants();
        Vect<?> properties = config.getProperties();
        var names = new TreeSet<String>();
        Collections.list(invariants.elements()).forEach(name -> names.add(name.toString()));
        Collections.list(properties.elements()).forEach(name -> names.add(name.toString()));
        return names;
    }

    private static Set<String> changedSwitches(Map<String, Object> baseline, Map<String, Object> mutant) {
        var names = new TreeSet<>(baseline.keySet());
        names.addAll(mutant.keySet());
        names.removeIf(name -> {
            var before = baseline.get(name);
            var after = mutant.get(name);
            if (!(isTag(before) || isTag(after) || name.matches("(?i)drift|mutant|mutation|policy"))) {
                return true;
            }
            return before != null && after != null && before.getClass() == after.getClass()
                && before.equals(after);
        });
        return names;
    }

    private static boolean isTag(Object value) {
        return value instanceof BoolValue || value instanceof StringValue || value instanceof ModelValue;
    }

    private static void emit(String cfg, String form, String detail) {
        System.out.println(cfg + "\t" + form + ": " + detail);
    }
}
