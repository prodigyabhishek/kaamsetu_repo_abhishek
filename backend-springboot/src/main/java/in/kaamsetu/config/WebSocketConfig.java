package in.kaamsetu.config;

import in.kaamsetu.websocket.LiveVoiceWebSocketHandler;
import java.net.URI;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpStatus;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.web.cors.CorsConfiguration;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;
import org.springframework.web.socket.server.HandshakeInterceptor;
import org.springframework.web.socket.server.standard.ServletServerContainerFactoryBean;

@Configuration
@EnableWebSocket
public class WebSocketConfig implements WebSocketConfigurer {

  @Bean
  public ServletServerContainerFactoryBean createWebSocketContainer() {
    ServletServerContainerFactoryBean container = new ServletServerContainerFactoryBean();
    container.setMaxTextMessageBufferSize(256 * 1024);
    container.setMaxBinaryMessageBufferSize(256 * 1024);
    container.setMaxSessionIdleTimeout(300_000L);
    return container;
  }

  private final LiveVoiceWebSocketHandler liveVoiceHandler;
  private final String allowedOrigins;

  public WebSocketConfig(
      LiveVoiceWebSocketHandler liveVoiceHandler,
      @Value("${kaamsetu.cors.allowed-origins:}") String allowedOrigins) {
    this.liveVoiceHandler = liveVoiceHandler;
    this.allowedOrigins = allowedOrigins;
  }

  @Override
  public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
    List<String> patterns = allowedOrigins == null || allowedOrigins.isBlank()
        ? List.of()
        : Arrays.stream(allowedOrigins.split(","))
            .map(String::trim)
            .filter(s -> !s.isEmpty())
            .toList();

    CorsConfiguration originPolicy = new CorsConfiguration();
    if (!patterns.isEmpty()) {
      originPolicy.setAllowedOriginPatterns(patterns);
    }

    HandshakeInterceptor originInterceptor = new HandshakeInterceptor() {
      @Override
      public boolean beforeHandshake(
          ServerHttpRequest request,
          ServerHttpResponse response,
          WebSocketHandler wsHandler,
          Map<String, Object> attributes) {
        String origin = request.getHeaders().getOrigin();
        if (origin == null || origin.isBlank()) {
          return true;
        }
        if (isSameOrigin(request, origin)) {
          return true;
        }
        if (!patterns.isEmpty() && originPolicy.checkOrigin(origin) != null) {
          return true;
        }
        response.setStatusCode(HttpStatus.FORBIDDEN);
        return false;
      }

      @Override
      public void afterHandshake(
          ServerHttpRequest request,
          ServerHttpResponse response,
          WebSocketHandler wsHandler,
          Exception exception) {
        // No-op
      }
    };

    registry.addHandler(liveVoiceHandler, "/ws/live")
        .addInterceptors(originInterceptor)
        .setAllowedOriginPatterns("*");
  }

  private static boolean isSameOrigin(ServerHttpRequest request, String originHeader) {
    try {
      URI originUri = URI.create(originHeader);
      URI requestUri = request.getURI();
      if (originUri.getHost() == null || requestUri.getHost() == null) {
        return false;
      }
      String forwardedProto = request.getHeaders().getFirst("X-Forwarded-Proto");
      String expectedScheme = forwardedProto != null && !forwardedProto.isBlank()
          ? forwardedProto.split(",")[0].trim()
          : requestUri.getScheme();
      if (expectedScheme == null || originUri.getScheme() == null) {
        return false;
      }
      if (!expectedScheme.equalsIgnoreCase(originUri.getScheme())) {
        return false;
      }
      if (!requestUri.getHost().equalsIgnoreCase(originUri.getHost())) {
        return false;
      }
      int expectedPort = normalizePort(expectedScheme, requestUri.getPort());
      int originPort = normalizePort(originUri.getScheme(), originUri.getPort());
      // Behind Cloud Run's TLS proxy, internal container port (e.g. 8080) differs from external 443.
      if (forwardedProto != null && !forwardedProto.isBlank()) {
        return originPort == defaultPort(expectedScheme);
      }
      return expectedPort == originPort;
    } catch (IllegalArgumentException ex) {
      return false;
    }
  }

  private static int defaultPort(String scheme) {
    return "https".equalsIgnoreCase(scheme) || "wss".equalsIgnoreCase(scheme) ? 443 : 80;
  }

  private static int normalizePort(String scheme, int port) {
    return port > 0 ? port : defaultPort(scheme);
  }
}
