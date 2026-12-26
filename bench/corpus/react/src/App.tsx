import React from 'react';
import { Button } from './raw-element';
import { Footer } from './Footer';

// The app root: no other component renders App, and it renders the most
// components, so no-error-boundary anchors here (no boundary wraps the tree).
// Toolbar here and Footer in its own file render <Button>: rendered in two
// files, Button is the project's wrapper for <button>, so raw-element reports
// the raw <button>s elsewhere.
export function App(): JSX.Element {
  return (
    <main>
      <Toolbar />
      <Footer />
    </main>
  );
}

function Toolbar(): JSX.Element {
  return <Button>Save</Button>;
}
