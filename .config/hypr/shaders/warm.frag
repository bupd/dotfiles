#version 300 es
precision highp float;
in vec2 v_texcoord;
uniform sampler2D tex;
layout(location = 0) out vec4 fragColor;

// Slight warm tint for eye comfort: keep red, trim green a little, blue by 5%.
void main() {
    vec4 c = texture(tex, v_texcoord);
    c.rgb *= vec3(1.0, 0.985, 0.95);
    fragColor = c;
}
