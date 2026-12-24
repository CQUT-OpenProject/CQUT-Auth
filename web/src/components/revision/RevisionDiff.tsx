import React from "react";
import { Card, Col, Empty, Row, theme, Typography } from "antd";
import type { ClientRevision } from "../../api/types";

const { Text } = Typography;

const DIFF_FIELDS = [
  ["redirectUris", "重定向 URI (Redirect URIs)"],
  ["postLogoutRedirectUris", "注销后重定向 URI (Post Logout Redirect URIs)"],
  ["scopeWhitelist", "允许的 Scopes (Scope Whitelist)"],
] as const;

export const RevisionDiff: React.FC<{
  active: ClientRevision | null;
  proposed: ClientRevision | null;
}> = ({ active, proposed }) => {
  const { token } = theme.useToken();
  if (!active && !proposed) return <Empty description="暂无配置版本" />;

  const panelStyle: React.CSSProperties = {
    border: `1px solid ${token.colorBorderSecondary}`,
    borderRadius: token.borderRadius,
    padding: "8px 12px",
    background: token.colorFillAlter,
    minHeight: "80px",
  };
  const labelStyle: React.CSSProperties = {
    display: "block",
    fontSize: "12px",
    marginBottom: "4px",
  };
  const emptyText = (label: string) => (
    <Text type="secondary" style={{ fontSize: "13px" }}>
      {label}
    </Text>
  );
  const diffLines = (
    items: string[],
    prefix: React.ReactNode,
    style: React.CSSProperties,
  ) =>
    items.map((item) => (
      <div
        className="revision-diff-value"
        key={item}
        style={{ fontFamily: "monospace", margin: "2px 0", ...style }}
      >
        {prefix}
        {item}
      </div>
    ));

  return (
    <Card title="配置版本对比" style={{ width: "100%" }}>
      {DIFF_FIELDS.map(([field, label]) => {
        const activeItems = active?.[field] ?? [];
        const proposedItems = proposed?.[field] ?? [];
        const activeSet = new Set(activeItems);
        const proposedSet = new Set(proposedItems);
        const unchanged = proposedItems.filter((x) => activeSet.has(x));
        const added = proposedItems.filter((x) => !activeSet.has(x));
        const removed = activeItems.filter((x) => !proposedSet.has(x));

        return (
          <div key={field} style={{ marginBottom: "20px" }}>
            <Text strong style={{ display: "block", marginBottom: "8px" }}>
              {label}
            </Text>
            <Row className="revision-diff-grid" gutter={[16, 12]}>
              <Col xs={24} md={12}>
                <div style={panelStyle}>
                  <Text type="secondary" style={labelStyle}>
                    当前生效值
                  </Text>
                  {activeItems.length === 0
                    ? emptyText("—")
                    : diffLines(activeItems, null, {})}
                </div>
              </Col>
              <Col xs={24} md={12}>
                <div style={panelStyle}>
                  <Text type="secondary" style={labelStyle}>
                    提案变更值
                  </Text>
                  {!proposed ? (
                    emptyText("无提案修改")
                  ) : proposedItems.length === 0 ? (
                    emptyText("—")
                  ) : (
                    <>
                      {diffLines(unchanged, "\u00a0\u00a0", {
                        color: token.colorText,
                      })}
                      {diffLines(added, "+ ", {
                        color: token.colorSuccessText,
                        background: token.colorSuccessBg,
                        padding: "0 4px",
                      })}
                      {diffLines(removed, "- ", {
                        color: token.colorErrorText,
                        background: token.colorErrorBg,
                        padding: "0 4px",
                        textDecoration: "line-through",
                      })}
                    </>
                  )}
                </div>
              </Col>
            </Row>
          </div>
        );
      })}
    </Card>
  );
};
