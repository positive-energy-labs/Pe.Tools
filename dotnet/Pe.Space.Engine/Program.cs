using Pe.Space.Engine;

var port = 0;
var maxMb = 768;
for (var i = 0; i < args.Length; i += 2) {
    if (i + 1 == args.Length || !int.TryParse(args[i + 1], out var value)) return Usage();
    switch (args[i]) {
        case "--port" when value is >= 0 and <= 65535:
            port = value;
            break;
        case "--max-mb" when value > 0:
            maxMb = value;
            break;
        default:
            return Usage();
    }
}

await HttpServer.Run(port, (long)maxMb << 20);
return 0;

static int Usage() {
    Console.Error.WriteLine("Usage: Pe.Space.Engine [--port 0..65535] [--max-mb <positive integer>]");
    return 2;
}
