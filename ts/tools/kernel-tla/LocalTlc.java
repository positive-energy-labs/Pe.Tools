import java.io.IOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.rmi.server.RMISocketFactory;

final class LocalTlc extends RMISocketFactory {
    private final InetAddress loopback = InetAddress.getLoopbackAddress();

    @Override
    public ServerSocket createServerSocket(int port) throws IOException {
        return new ServerSocket(port, 0, loopback);
    }

    @Override
    public Socket createSocket(String host, int port) throws IOException {
        return RMISocketFactory.getDefaultSocketFactory().createSocket(host, port);
    }

    public static void main(String[] args) throws Exception {
        // TLC 2.19 exports its fingerprint set over RMI even in local mode.
        LocalTlc sockets = new LocalTlc();
        System.setProperty("java.rmi.server.hostname", sockets.loopback.getHostAddress());
        RMISocketFactory.setSocketFactory(sockets);
        tlc2.TLC.main(args);
    }
}
