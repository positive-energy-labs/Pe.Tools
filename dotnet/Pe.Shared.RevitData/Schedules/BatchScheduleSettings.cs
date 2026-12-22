using System.ComponentModel;
using System.ComponentModel.DataAnnotations;

namespace Pe.Shared.RevitData.Schedules;

[Description("Settings for batch schedule creation.\nContains a simple array of schedule profile file paths to run.\n            ")]
public class BatchScheduleSettings {
    [Description(
        "List of schedule profile JSON files to create in batch. Paths are relative to the schedules/ directory.")]
    [Required]
    public List<string> ScheduleFiles { get; set; } = [];
}