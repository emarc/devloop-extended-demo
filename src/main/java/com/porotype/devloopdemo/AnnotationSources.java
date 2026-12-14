package com.porotype.devloopdemo;

import com.vaadin.flow.component.UI;
import com.vaadin.flow.component.internal.ComponentTracker;
import com.vaadin.flow.dom.Element;
import com.vaadin.flow.internal.nodefeature.ElementData;
import com.vaadin.flow.server.VaadinSession;
import jakarta.servlet.http.HttpServletRequest;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;

import java.util.ArrayList;
import java.util.List;

/**
 * Tells the dev loop where the components of a UI annotation come from. The
 * Annotations panel names components by their UI and node id, which only this
 * JVM can resolve: here each gets the source line that created it and the one
 * that added it to its parent (Flow tracks both in development mode), and the
 * annotation gets its view's class. With that Claude can go from an annotation
 * to the code without opening a browser.
 */
final class AnnotationSources {

    private static final ObjectMapper JSON = new ObjectMapper();

    private AnnotationSources() {
    }

    /** The annotation with source locations added; unchanged if it can't be read. */
    static byte[] add(byte[] annotation, HttpServletRequest request) {
        var httpSession = request.getSession(false);
        if (httpSession == null) {
            return annotation;
        }
        try {
            if (!(JSON.readTree(annotation) instanceof ObjectNode json)) {
                return annotation;
            }
            for (var session : VaadinSession.getAllSessions(httpSession)) {
                session.lock();
                try {
                    var ui = session.getUIById(json.path("uiId").asInt(-1));
                    if (ui != null) {
                        addView(ui, json);
                        components(json).forEach(component -> addSource(ui, component));
                    }
                } finally {
                    session.unlock();
                }
            }
            return JSON.writeValueAsBytes(json);
        } catch (RuntimeException e) {
            return annotation;
        }
    }

    private static List<ObjectNode> components(ObjectNode annotation) {
        var components = new ArrayList<ObjectNode>();
        for (JsonNode list : List.of(annotation.path("targets"), annotation.path("point").path("refs"))) {
            list.forEach(component -> {
                if (component instanceof ObjectNode object) {
                    components.add(object);
                }
            });
        }
        return components;
    }

    private static void addView(UI ui, ObjectNode annotation) {
        var chain = ui.getInternals().getActiveRouterTargetsChain();
        if (!chain.isEmpty()) {
            annotation.put("viewClass", chain.get(0).getClass().getName());
        }
    }

    private static void addSource(UI ui, ObjectNode target) {
        if (target.path("uiId").asInt(-1) != ui.getUIId()) {
            return;
        }
        var node = ui.getInternals().getStateTree().getNodeById(target.path("nodeId").asInt(-1));
        if (node == null || !node.hasFeature(ElementData.class)) {
            return;
        }
        Element.get(node).getComponent().ifPresent(component -> {
            target.put("javaClass", component.getClass().getName());
            putLocation(target, "source", ComponentTracker.findCreate(component));
            putLocation(target, "attach", ComponentTracker.findAttach(component));
        });
    }

    private static void putLocation(ObjectNode target, String key, ComponentTracker.Location location) {
        if (location != null) {
            target.putObject(key).put("className", location.className()).put("file", location.filename())
                    .put("method", location.methodName()).put("line", location.lineNumber());
        }
    }
}
